import type { AppSyncResolverHandler } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { LocationClient, CalculateRouteMatrixCommand } from '@aws-sdk/client-location';
import ngeohash from 'ngeohash';

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const locationClient = new LocationClient({});

const TABLE_NAME = process.env.ROAD_ASSIST_TABLE_NAME!;
const ROUTE_CALCULATOR_NAME = process.env.ROUTE_CALCULATOR_NAME!;

interface LocateAndFindNearestTruckArgs {
  incidentId: string;
  locationGeohash: string;
}

interface NearestTruckResult {
  truckId: string | null;
  estimatedArrivalMinutes: number;
  truckType: string | null;
  driverPhone: string | null;
}

export const handler: AppSyncResolverHandler<
  LocateAndFindNearestTruckArgs,
  NearestTruckResult
> = async (event) => {
  
  // --- START OF UNIVERSAL ADAPTER ---
  let args: any = {};

  if (event.arguments) {
    // AppSync GraphQL invocation
    args = event.arguments;
  } else if ((event as any).Details?.Parameters) {
    // Amazon Connect classic flow module invocation
    args = (event as any).Details.Parameters;
  } else if ((event as any).body) {
    // Function URL POST with JSON body (Amazon Connect "External" type)
    const body = (event as any).body;
    args = typeof body === 'string' ? JSON.parse(body) : body;
  } else {
    // Direct payload (e.g., from AWS Console Lambda Test tab)
    args = event;
  }
  // --- END OF UNIVERSAL ADAPTER ---

  let { incidentId } = args;
  const BAHRAIN_CENTER = 'thev0z';
  let locationGeohash: string = (args.locationGeohash && args.locationGeohash !== 'LOCATION_REQUIRED')
    ? args.locationGeohash
    : BAHRAIN_CENTER;

  // ── contactId fallback: recover incidentId/geohash when LLM passes empty strings ──
  // The agent sometimes passes incidentId:"" due to tool-call parameter binding issues.
  // When this happens, use contactId to find the most recent active incident.
  const contactId = args.contactId || args.nlx_context?.contactId || (event as any).Details?.ContactData?.ContactId || '';
  if (!incidentId && contactId) {
    console.warn('[locateAndFindNearestTruck] Empty incidentId — attempting recovery via contactId:', contactId);
    try {
      // Search for incident created with this contactId as initialContactId
      const { QueryCommand: QC } = await import('@aws-sdk/lib-dynamodb');
      const scanRes = await ddb.send(new QC({
        TableName: TABLE_NAME,
        IndexName: 'EntityStatusIndex',
        KeyConditionExpression: 'entityType = :et AND #st = :st',
        ExpressionAttributeNames: { '#st': 'status' },
        ExpressionAttributeValues: { ':et': 'INCIDENT_METADATA', ':st': 'INTAKE' },
        Limit: 10,
      })).catch(() => ({ Items: [] as any[] }));
      const match = (scanRes.Items ?? []).find(i => {
        try {
          const d = typeof i.data === 'string' ? JSON.parse(i.data) : i.data;
          return d?.initialContactId === contactId;
        } catch { return false; }
      });
      if (match) {
        incidentId = (match.PK as string).replace('INC#', '');
        const d = typeof match.data === 'string' ? JSON.parse(match.data) : match.data;
        if (d?.locationGeohash && d.locationGeohash !== 'LOCATION_REQUIRED') {
          locationGeohash = d.locationGeohash;
        }
        console.log('[locateAndFindNearestTruck] Recovered incidentId:', incidentId, 'geo:', locationGeohash);
      }
    } catch (e) {
      console.warn('[locateAndFindNearestTruck] contactId recovery failed:', e);
    }
  }

  if (!incidentId) {
    console.error('Missing incidentId. Received:', JSON.stringify({ incidentId: args.incidentId, locationGeohash: args.locationGeohash, contactId }));
    return { error: 'MISSING_INCIDENT_ID_OR_GEOHASH', truckId: null, estimatedArrivalMinutes: 0, truckType: null, driverPhone: null } as any;
  }

  if (false) { // replaced by above
    return {
      truckId: null,
      estimatedArrivalMinutes: 0,
      truckType: null,
      driverName: null,
      driverPhone: null,
    };
  }
  if (args.locationGeohash === 'LOCATION_REQUIRED' || !args.locationGeohash) {
    console.warn('[locateAndFindNearestTruck] No customer location — using Bahrain center for proximity estimate.');
  }

  // 1. Decode coordinates
  const decoded = ngeohash.decode(locationGeohash.slice(0, 6));
  const customerLat = decoded.latitude;
  const customerLong = decoded.longitude;

  // 2. Query ALL available trucks using EntityStatusIndex (GSI6).
  //    entityType = TOW_TRUCK_STATUS, status = AVAILABLE
  //    No geohash zone list needed — works anywhere in the world.
  const allAvailableResults = await ddb.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: 'EntityStatusIndex',
      KeyConditionExpression: 'entityType = :et AND #st = :av',
      ExpressionAttributeNames: { '#st': 'status' },
      ExpressionAttributeValues: {
        ':et': 'TOW_TRUCK_STATUS',
        ':av': 'AVAILABLE',
      },
    })
  ).catch(() => ({ Items: [] as any[] }));

  const candidateTrucks = allAvailableResults.Items ?? [];

  console.log(`[locateAndFindNearestTruck] Found ${candidateTrucks.length} available trucks via EntityStatusIndex`);

  if (candidateTrucks.length === 0) {
    console.warn('[locateAndFindNearestTruck] No available trucks found');
    return {
      truckId: null,
      estimatedArrivalMinutes: 0,
      truckType: null,
      driverName: null,
      driverPhone: null,
    };
  }

  // 3. Parse coordinates for each truck
  const trucksWithCoords = candidateTrucks.map((truck) => {
    const payload = typeof truck.data === 'string' ? JSON.parse(truck.data) : truck.data ?? {};
    let lat: number, lng: number;
    if (payload.currentLat !== undefined && payload.currentLong !== undefined) {
      lat = Number(payload.currentLat);
      lng = Number(payload.currentLong);
    } else {
      const coords = ngeohash.decode((payload.locationGeohash || locationGeohash).slice(0, 6));
      lat = coords.latitude;
      lng = coords.longitude;
    }
    return { truck, lat, lng };
  });

  // 3a. Haversine pre-filter — keep the 10 closest trucks by straight-line distance.
  //     This caps the RouteMatrix call at 10 elements regardless of fleet size,
  //     avoiding unnecessary Location Service charges and staying well within
  //     the 350-departure API limit.
  const PRE_FILTER_COUNT = 10;
  const toRad = (d: number) => d * Math.PI / 180;
  const haversine = (lat1: number, lng1: number, lat2: number, lng2: number): number => {
    const R = 6371; // km
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a = Math.sin(dLat / 2) ** 2 +
              Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  };

  const shortlisted = trucksWithCoords
    .map(t => ({ ...t, km: haversine(customerLat, customerLong, t.lat, t.lng) }))
    .sort((a, b) => a.km - b.km)
    .slice(0, PRE_FILTER_COUNT);

  console.log(`[locateAndFindNearestTruck] Pre-filter: ${candidateTrucks.length} → ${shortlisted.length} trucks sent to RouteMatrix`);

  const shortlistedTrucks = shortlisted.map(s => s.truck);
  const departurePositions: number[][] = shortlisted.map(s => [s.lng, s.lat]);

  // 4. Execute AWS Location Service RouteMatrix on the shortlist only
  let bestIndex = 0;
  let minDurationSeconds = Number.MAX_SAFE_INTEGER;

  try {
    const matrixResult = await locationClient.send(
      new CalculateRouteMatrixCommand({
        CalculatorName: ROUTE_CALCULATOR_NAME,
        DeparturePositions: departurePositions,
        DestinationPositions: [[customerLong, customerLat]],
        TravelMode: 'Truck', // Esri supports 'Truck' routing
      })
    );

    matrixResult.RouteMatrix?.forEach((row, idx) => {
      const cell = row[0];
      if (cell?.DurationSeconds !== undefined && cell.DurationSeconds < minDurationSeconds) {
        minDurationSeconds = cell.DurationSeconds;
        bestIndex = idx;
      }
    });
  } catch (err) {
    console.warn('RouteMatrix fallback to closest by straight-line distance:', err);
    bestIndex = 0; // shortlisted[0] is already the closest by haversine
    minDurationSeconds = Math.round(shortlisted[0].km / 40 * 3600); // assume 40 km/h
  }

  const winningTruck = shortlistedTrucks[bestIndex];
  const truckData = typeof winningTruck.data === 'string' ? JSON.parse(winningTruck.data) : winningTruck.data ?? {};
  const truckId = (winningTruck.PK as string).replace('TRUCK#', '');
  const etaMinutes = Math.max(1, Math.ceil(minDurationSeconds / 60));
  const truckType = truckData.truckType || 'FLATBED';

  // 5. SAFELY MERGE METADATA (Prevent Data Loss)
  const existingRecord = await ddb.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: { PK: `INC#${incidentId}`, SK: 'METADATA' }
    })
  );
  
  const rawExistingData = existingRecord.Item?.data;
  const existingData = rawExistingData
    ? (typeof rawExistingData === 'string' ? JSON.parse(rawExistingData) : rawExistingData)
    : {};

  // 6. Fetch driver profile FIRST so driverName/driverPhone are available for mergedData
  let driverName: string | null = null;
  let driverPhone: string | null = null;

  try {
    const profileRes = await ddb.send(
      new GetCommand({
        TableName: TABLE_NAME,
        Key: { PK: `TRUCK#${truckId}`, SK: 'PROFILE' },
      })
    );
    if (profileRes.Item?.data) {
      const profileData = typeof profileRes.Item.data === 'string'
        ? JSON.parse(profileRes.Item.data)
        : profileRes.Item.data;
      driverName  = profileData.driverName  || null;
      driverPhone = profileData.driverPhone || null;
    }
  } catch (err) {
    console.warn('[locateAndFindNearestTruck] Could not fetch truck profile:', err);
  }

  // Build merged data including driver details
  const mergedData = {
    ...existingData, // Keep customer phone, plate number, payment status
    customerLat,
    customerLong,
    locationGeohash,
    candidateTruckId: truckId,
    estimatedArrivalMinutes: etaMinutes,
    dispatchStatus: 'TRUCK_ASSIGNED',
    truckType,
    driverName:  driverName  ?? existingData.driverName  ?? null,
    driverPhone: driverPhone ?? existingData.driverPhone ?? null,
  };

  // Write GSI3PK/GSI3SK so the driver can query their candidate missions immediately.
  const nowTs = new Date().toISOString();
  const invertedTs = String(9999999999999 - Date.now()).padStart(13, '0');

  await ddb.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { PK: `INC#${incidentId}`, SK: 'METADATA' },
      UpdateExpression: `SET #data = :updatedData,
        GSI3PK = :gsi3pk, GSI3SK = :gsi3sk,
        GSI4PK = :gsi4pk, GSI4SK = :gsi4sk,
        createdAt = if_not_exists(createdAt, :ts),
        updatedAt = :ts`,
      ExpressionAttributeNames: { '#data': 'data' },
      ExpressionAttributeValues: {
        ':updatedData': JSON.stringify(mergedData),
        ':gsi3pk': `TRUCK#${truckId}`,
        ':gsi3sk': `CANDIDATE#${invertedTs}#${incidentId}`,
        ':gsi4pk': 'OPS_STATUS#TRIAGE',
        ':gsi4sk': `SEV#NORMAL#${nowTs}`,
        ':ts':     nowTs,
      },
    })
  );

  console.log(`[locateAndFindNearestTruck] Winner: ${truckId} | ETA: ${etaMinutes}min | Driver: ${driverName} | Phone: ${driverPhone}`);

  return {
    truckId,
    estimatedArrivalMinutes: etaMinutes,
    truckType,
    driverName,
    driverPhone,
  };
};