import type { AppSyncResolverHandler } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { ulid } from 'ulid';

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const TABLE_NAME = process.env.ROAD_ASSIST_TABLE_NAME!;
const AGENTCORE_MEMORY_ID = process.env.AGENTCORE_MEMORY_ID || 'mem-roadassist-enterprise';

interface IncidentMemoryContext {
  incidentId: string;
  customerId: string;
  customerPhone: string;
  customerName: string;   
  membershipTier: string;
  defaultPlate: string;
  incidentType: string;        
  incidentDescription: string; 
  locationGeohash: string;
  languagePreference: string;
  agentCoreMemoryId: string;
  agentCoreActorIdCustomer: string;
  agentCoreActorIdVehicle: string;
  agentCoreSessionId: string;
}

// ── normaliseString ────────────────────────────────────────────────────────────
function normaliseString(raw: unknown, fallback = 'UNKNOWN'): string {
  if (!raw) return fallback;

  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return fallback;

    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        return normaliseString(parsed, fallback);
      } catch {
        return trimmed; 
      }
    }
    return trimmed;
  }

  if (Array.isArray(raw) && raw.length > 0) {
    return normaliseString(raw[0], fallback);
  }

  if (typeof raw === 'object') {
    const values = Object.values(raw as Record<string, unknown>);
    if (values.length > 0) return normaliseString(values[0], fallback);
  }

  return fallback;
}

// ── normalizePhone ─────────────────────────────────────────────────────────────
function normalizePhone(phone: string | undefined): string | undefined {
  if (!phone) return undefined;
  // If it looks like an email, return as-is — do not strip characters
  if (phone.includes('@')) return phone;
  // Remove all non-digit characters for phone numbers (strips dashes, spaces, parens)
  const digits = phone.replace(/\D/g, '');
  return digits || undefined;
}


// ── Channel type resolver ─────────────────────────────────────────────────────
function resolveChannelType(channel?: string): 'WEBRTC' | 'VOICE' | 'CHAT' {
  if (channel === 'WEBRTC' || channel === 'WEBRTC_API') return 'WEBRTC';
  if (channel === 'VOICE' || channel === 'INBOUND') return 'VOICE';
  return 'CHAT';
}

// ── CONTACT# pointer for O(1) incidentId recovery in locateAndFindNearestTruck ─
async function upsertContactIncidentPointer(
  contactId: string | undefined,
  incidentId: string,
  locationGeohash: string,
  channelType: string,
  nowIso: string
): Promise<void> {
  if (!contactId || !incidentId) return;
  try {
    await ddb.send(new PutCommand({
      TableName: TABLE_NAME,
      Item: {
        PK: `CONTACT#${contactId}`,
        SK: 'INCIDENT',
        entityType: 'CONTACT_INCIDENT_POINTER',
        contactId,
        incidentId,
        locationGeohash,
        channelType,
        updatedAt: nowIso,
      },
    }));
  } catch (e) {
    console.warn('[syncIncidentAndMemory] Pointer upsert failed (non-critical):', e);
  }
}

export const handler = async (event: any): Promise<IncidentMemoryContext> => {
  // Log the event source for debugging
  const eventSource = event.arguments ? 'AppSync' : event.Details?.Parameters ? 'Connect' : event.body ? 'FunctionURL' : 'Unknown';
  console.log('[syncIncidentAndMemory] Raw arg keys:', Object.keys(
    event.arguments || event.Details?.Parameters || (event.body ? (typeof event.body === 'string' ? JSON.parse(event.body) : event.body) : event) || {}
  ));
  console.log(`[syncIncidentAndMemory] Event source: ${eventSource}`, JSON.stringify({
    hasArguments: !!event.arguments,
    hasDetails: !!event.Details,
    hasBody: !!event.body,
    detailsParams: event.Details?.Parameters ? Object.keys(event.Details.Parameters) : [],
  }));
  const args = event.arguments || event.Details?.Parameters || (event.body ? (typeof event.body === 'string' ? JSON.parse(event.body) : event.body) : event) || {};

  // Extract args — support AppSync direct path, Connect form path, and widget FAB path
  const {
    contactId,
    customerIdentifier: rawCustomerIdentifier,
    customerIdentifierFallback,
    customerPhone: rawCustomerPhone,
    voicePhoneNumber,
    languagePreference,
    channel,
    plateNumber,
    incidentType,
    incidentDescription,
    locationGeohash,
    customerName: rawCustomerName,
  } = args;

  // Normalize AI-collected customer name: reject placeholders
  const GUEST_VALUES = new Set(['', 'guest', 'unknown', 'none', 'undefined', 'n/a']);
  const collectedName = (rawCustomerName && !GUEST_VALUES.has(String(rawCustomerName).trim().toLowerCase()))
    ? String(rawCustomerName).trim()
    : null;

  // Resolve customerIdentifier
  const rawId = (rawCustomerIdentifier && String(rawCustomerIdentifier).trim())
    ? String(rawCustomerIdentifier).trim()
    : (customerIdentifierFallback && String(customerIdentifierFallback).trim())
    ? String(customerIdentifierFallback).trim()
    : '';
  // Normalize: strip leading + and all non-digit characters for phone numbers.
  // For emails (contain @), keep as-is.
  // e.g. '+97333787388' → '97333787388', '337-87-388' → '33787388'
  const customerIdentifier = rawId
    ? (rawId.includes('@') ? rawId : rawId.replace(/^\+/, '').replace(/\D/g, '') || rawId)
    : '';

  if (!contactId || !customerIdentifier) {
    // Lookup-only mode: contactId or customerIdentifier missing
    // For WebRTC voice calls, customerIdentifier arrives empty because the widget's
    // contact attributes are set on the chat contact, not the voice contact.
    // If we have a contactId but no customerIdentifier, use a temp identifier
    // so the agent at least has an incidentId to work with.
    const isWebRTCChannel = channel === 'WEBRTC' || channel === 'WEBRTC_API';
    const tempId = contactId ? `WEBRTC_${contactId.slice(0, 8)}` : '';
    // Treat WEBRTC_API same as WEBRTC for temp incident creation
    if (contactId && !customerIdentifier) {
      console.warn('[syncIncidentAndMemory] WebRTC voice call: no customerIdentifier, using temp ID', { contactId, tempId });
      const nowIso = new Date().toISOString();
      const iid = ulid();
      // Use the GPS geohash from widget if available, otherwise LOCATION_REQUIRED
      const tempGeo = (locationGeohash && locationGeohash !== 'LOCATION_REQUIRED' && locationGeohash !== 'thev0z')
        ? locationGeohash : 'LOCATION_REQUIRED';
      await ddb.send(new PutCommand({
        TableName: TABLE_NAME,
        Item: {
          PK: `INC#${iid}`, SK: 'METADATA',
          entityType: 'INCIDENT_METADATA', status: 'INTAKE',
          recordCreatedAt: nowIso, createdAt: nowIso, updatedAt: nowIso,
          incidentType: 'UNKNOWN', incidentDescription: 'WebRTC call - details to be collected by agent',
          customerPhone: tempId, incidentPlate: 'UNKNOWN',
          locationGeohash: tempGeo,
          channelType: 'WEBRTC',
          coveredByPolicy: false, dispatchFeeAmount: 50,
          paymentStatus: 'PENDING_CUSTOMER_PAYMENT',
          GSI1PK: `CUST#${tempId}`, GSI1SK: `STATUS#OPEN#${nowIso}`,
          GSI4PK: 'OPS_STATUS#INTAKE', GSI4SK: `SEV#NORMAL#${nowIso}`,
          agentCoreMemoryId: AGENTCORE_MEMORY_ID,
          agentCoreActorIdCustomer: `CUST#${tempId}`,
          agentCoreActorIdVehicle: 'VEH#UNKNOWN',
          agentCoreSessionId: iid,
          data: JSON.stringify({
            incidentId: iid, customerId: tempId, customerPhone: tempId,
            channelType: 'WEBRTC', incidentPlate: 'UNKNOWN',
            locationGeohash: tempGeo, initialContactId: contactId,
            incidentStatus: 'INTAKE', createdAt: nowIso,
          }),
        },
      }));
      await upsertContactIncidentPointer(contactId, iid, tempGeo, 'WEBRTC', nowIso);
      return {
        incidentId: iid, customerId: tempId, customerPhone: tempId,
        customerName: 'Guest', membershipTier: 'GUEST', defaultPlate: 'UNKNOWN',
        incidentType: 'UNKNOWN', incidentDescription: '', locationGeohash: tempGeo,
        languagePreference: 'en', agentCoreMemoryId: AGENTCORE_MEMORY_ID,
        agentCoreActorIdCustomer: `CUST#${tempId}`,
        agentCoreActorIdVehicle: 'VEH#UNKNOWN', agentCoreSessionId: iid,
      };
    }
    // No contactId at all — return guest profile
    console.warn('[syncIncidentAndMemory] Lookup mode: missing identifiers, returning Guest profile', {
      contactId, rawCustomerIdentifier, customerIdentifierFallback,
      voicePhoneNumber, source: eventSource,
    });
    // Try to look up by voicePhoneNumber directly if available
    const lookupPhone = normalizePhone(voicePhoneNumber);
    if (lookupPhone) {
      try {
        const { QueryCommand: QC2 } = await import('@aws-sdk/lib-dynamodb');
        const phoneQ = await ddb.send(new QC2({
          TableName: TABLE_NAME,
          IndexName: 'GSI3',
          KeyConditionExpression: 'GSI3PK = :phone',
          ExpressionAttributeValues: { ':phone': `PHONE#${lookupPhone}` },
          Limit: 1,
        }));
        if (phoneQ.Items && phoneQ.Items.length > 0) {
          const prof = phoneQ.Items[0];
          let pd: any = prof.data;
          if (typeof pd === 'string') pd = JSON.parse(pd);
          if (typeof pd === 'string') pd = JSON.parse(pd);
          const name = pd?.driverName || pd?.customerName || 'Guest';
          const cars: string[] = Array.isArray(pd?.cars) ? pd.cars : [];
          const tier = pd?.membershipTier || 'GUEST';
          return {
            incidentId: '', customerId: lookupPhone, customerPhone: lookupPhone,
            customerName: name, membershipTier: tier,
            defaultPlate: cars[0] || 'UNKNOWN',
            incidentType: 'UNKNOWN', incidentDescription: '',
            locationGeohash: '', languagePreference: 'en',
            agentCoreMemoryId: AGENTCORE_MEMORY_ID,
            agentCoreActorIdCustomer: `CUST#${lookupPhone}`,
            agentCoreActorIdVehicle: '', agentCoreSessionId: '',
          };
        }
      } catch (e) {
        console.warn('[syncIncidentAndMemory] Phone lookup failed:', e);
      }
    }
    return {
      incidentId: '', customerId: '', customerPhone: '',
      customerName: 'Guest', membershipTier: 'GUEST', defaultPlate: 'UNKNOWN',
      incidentType: 'UNKNOWN', incidentDescription: '', locationGeohash: '',
      languagePreference: 'en',
      agentCoreMemoryId: AGENTCORE_MEMORY_ID,
      agentCoreActorIdCustomer: '', agentCoreActorIdVehicle: '', agentCoreSessionId: '',
    };
  }

  const safePlateNumber  = normaliseString(plateNumber,  'UNKNOWN');
  // Map raw incidentType to canonical enum.
  // If the AI passes 'OTHER' or 'UNKNOWN', try to infer from the description.
  const INCIDENT_KEYWORDS: Record<string, string> = {
    'flat tire': 'FLAT_TIRE', 'puncture': 'FLAT_TIRE', 'tyre': 'FLAT_TIRE',
    'battery': 'DEAD_BATTERY', 'dead battery': 'DEAD_BATTERY', 'jump start': 'DEAD_BATTERY',
    'overheat': 'ENGINE_OVERHEAT', 'engine': 'ENGINE_OVERHEAT', 'cooling': 'ENGINE_OVERHEAT',
    'locked': 'LOCKED_OUT', 'lock': 'LOCKED_OUT', 'keys': 'LOCKED_OUT', 'lockout': 'LOCKED_OUT',
    'accident': 'ACCIDENT', 'crash': 'ACCIDENT', 'collision': 'ACCIDENT',
    'tow': 'TOW_NEEDED', 'towing': 'TOW_NEEDED',
    'ac ': 'ENGINE_OVERHEAT', 'air condition': 'ENGINE_OVERHEAT', 'cooling system': 'ENGINE_OVERHEAT',
    'belt': 'ENGINE_OVERHEAT', 'cut belt': 'ENGINE_OVERHEAT',
    'fuel': 'OTHER', 'out of fuel': 'OTHER', 'petrol': 'OTHER',
    'oil leak': 'OTHER', 'oil leaking': 'OTHER', 'oil': 'OTHER',
    'noise': 'OTHER', 'strange noise': 'OTHER', 'weird noise': 'OTHER',
    'smoke': 'OTHER', 'overheating': 'ENGINE_OVERHEAT',
    'stall': 'OTHER', 'stalled': 'OTHER', 'won t start': 'DEAD_BATTERY', 'wont start': 'DEAD_BATTERY',
  };
  // Map View display labels → enum values (the View sends "Flat Tire" not "FLAT_TIRE")
  const LABEL_TO_ENUM: Record<string, string> = {
    'flat tire':     'FLAT_TIRE',
    'flat tyre':     'FLAT_TIRE',
    'dead battery':  'DEAD_BATTERY',
    'engine problem':'ENGINE_OVERHEAT',
    'engine':        'ENGINE_OVERHEAT',
    'locked out':    'LOCKED_OUT',
    'lock out':      'LOCKED_OUT',
    'accident':      'ACCIDENT',
    'need tow':      'TOW_NEEDED',
    'tow':           'TOW_NEEDED',
    'other':         'OTHER',
  };

  const rawNorm = normaliseString(incidentType, 'UNKNOWN');
  // If it looks like a display label (contains space or is mixed-case), map it to enum
  const lowerRaw = rawNorm.toLowerCase().trim();
  let rawIncidentType = LABEL_TO_ENUM[lowerRaw] || rawNorm;

  // Only infer from keywords when truly unknown — never override an explicit customer selection
  if (rawIncidentType === 'UNKNOWN') {
    const descLower = (incidentDescription || '').toLowerCase();
    for (const [keyword, mapped] of Object.entries(INCIDENT_KEYWORDS)) {
      if (descLower.includes(keyword)) { rawIncidentType = mapped; break; }
    }
  }
  const safeIncidentType = rawIncidentType;
   let safeGeohash = normaliseString(locationGeohash, 'LOCATION_REQUIRED');

  // Normalize phone number from contact attributes or fallback to customerIdentifier
  const normalizedPhone = normalizePhone(voicePhoneNumber || rawCustomerPhone);
  const resolvedPhone = normalizedPhone || customerIdentifier;


  let safeDescription = normaliseString(incidentDescription, 'None provided');
  if (!safeDescription || safeDescription.trim() === '') {
    safeDescription = 'None provided';
  }

  // Detect Arabic: if description or any arg contains Arabic Unicode block characters,
  // override languagePreference to 'ar' so the contact flow routes to ArabicSupport queue.
  const ARABIC_REGEX = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/;
  const hasArabic = ARABIC_REGEX.test(safeDescription) ||
                    ARABIC_REGEX.test(String(args.incidentType || '')) ||
                    ARABIC_REGEX.test(String(args.languagePreference || ''));
  const safeLanguage = hasArabic ? 'ar' : normaliseString(languagePreference, 'en');



  console.log('[syncIncidentAndMemory] Normalised args:', {
    customerIdentifier,
    resolvedPhone,
    safePlateNumber,
    safeIncidentType,
    safeGeohash,
    safeLanguage,
    safeDescription: safeDescription.slice(0, 80),
  });

  const nowIso = new Date().toISOString();

  // Try to fetch existing customer profile
  const profileRes = await ddb.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: { PK: `CUST#${customerIdentifier}`, SK: 'PROFILE' },
    })
  );

  let finalCustomerPhone = resolvedPhone;
  let customerName       = 'Guest';   
  let membershipTier     = 'GUEST';
  let isCovered          = false;
  let dispatchFee        = 150.00;

  if (profileRes.Item && profileRes.Item.data) {
    // Parse existing profile
    let profileData: any = {};
    try {
      const raw = profileRes.Item.data;
      const once = typeof raw === 'string' ? JSON.parse(raw) : raw;
      profileData = typeof once === 'string' ? JSON.parse(once) : once;
    } catch (parseErr) {
      console.warn('[syncIncidentAndMemory] Failed to parse profile data blob:', parseErr);
    }

    finalCustomerPhone = profileData.customerPhone || resolvedPhone;
    customerName = profileData.driverName || profileData.customerName || 'Guest';

    // If the AI collected a real name but the profile has 'Guest', update it
    if (collectedName && (!profileData.customerName || profileData.customerName === 'Guest')) {
      customerName = collectedName;
      try {
        const { UpdateCommand: UC2 } = await import('@aws-sdk/lib-dynamodb');
        const updatedBlob = { ...profileData, customerName: collectedName, updatedAt: nowIso };
        await ddb.send(new UC2({
          TableName: TABLE_NAME,
          Key: { PK: `CUST#${customerIdentifier}`, SK: 'PROFILE' },
          UpdateExpression: 'SET #data = :d, updatedAt = :ts',
          ExpressionAttributeNames: { '#data': 'data' },
          ExpressionAttributeValues: { ':d': JSON.stringify(updatedBlob), ':ts': nowIso },
        }));
        console.log(`[syncIncidentAndMemory] Updated GUEST profile customerName="${collectedName}" for ${customerIdentifier}`);
      } catch (e) { console.warn('[syncIncidentAndMemory] Profile name update failed:', e); }
    }

    const registeredCars: string[] = Array.isArray(profileData.cars) ? profileData.cars : [];

    if (registeredCars.includes(safePlateNumber)) {
      isCovered      = true;
      membershipTier = 'GOLD';
      dispatchFee    = 0.00;
      console.log(`[syncIncidentAndMemory] Plate ${safePlateNumber} COVERED. customerName="${customerName}"`);
    } else {
      isCovered      = false;
      membershipTier = 'GUEST';
      dispatchFee    = 50.00;
      console.log(`[syncIncidentAndMemory] Plate ${safePlateNumber} NOT covered. customerName="${customerName}"`);
    }
  } else {
    // No profile found - check if customer exists by phone number (subscription verification)
    if (normalizedPhone) {
      try {
        const phoneQuery = await ddb.send(
          new QueryCommand({
            TableName: TABLE_NAME,
            IndexName: 'GSI3',
            KeyConditionExpression: 'GSI3PK = :phone',
            ExpressionAttributeValues: {
              ':phone': `PHONE#${normalizedPhone}`,
            },
            Limit: 1,
          })
        );
        
        if (phoneQuery.Items && phoneQuery.Items.length > 0) {
          const existingProfile = phoneQuery.Items[0];
          console.log(`[syncIncidentAndMemory] Found existing customer by phone: ${normalizedPhone}`);
          
          if (existingProfile.data) {
            try {
              const phoneProfileData = typeof existingProfile.data === 'string' 
                ? JSON.parse(existingProfile.data) 
                : existingProfile.data;
              
              customerName = phoneProfileData.customerName || phoneProfileData.driverName || 'Guest';
              membershipTier = phoneProfileData.membershipTier || 'GUEST';
              
              // Check if this plate is registered under this customer
              const registeredCars: string[] = Array.isArray(phoneProfileData.cars) ? phoneProfileData.cars : [];
              if (registeredCars.includes(safePlateNumber)) {
                isCovered = true;
                dispatchFee = 0.00;
                membershipTier = phoneProfileData.membershipTier || 'GOLD';
                console.log(`[syncIncidentAndMemory] Phone lookup: plate ${safePlateNumber} COVERED for ${customerName}`);
              } else if (safePlateNumber !== 'UNKNOWN') {
                // Known customer, unregistered plate — keep their name, charge standard fee
                isCovered = false;
                dispatchFee = 50.00;
                console.log(`[syncIncidentAndMemory] Phone lookup: known customer ${customerName} with unregistered plate ${safePlateNumber}`);
              }
              
              // Check subscription status override
              if (phoneProfileData.subscriptionStatus === 'ACTIVE') {
                isCovered = true;
                dispatchFee = 0.00;
                console.log(`[syncIncidentAndMemory] Active subscription found for ${normalizedPhone}`);
              }
            } catch (err) {
              console.warn('[syncIncidentAndMemory] Failed to parse phone lookup profile:', err);
            }
          }
        }
      } catch (err) {
        console.error('[syncIncidentAndMemory] Phone lookup failed:', err);
      }
    }

    // Create new GUEST profile
    await ddb.send(
      new PutCommand({
        TableName: TABLE_NAME,
        Item: {
          PK: `CUST#${customerIdentifier}`,
          SK: 'PROFILE',
          entityType: 'CUSTOMER_PROFILE',
          status: 'GUEST',
          recordCreatedAt: nowIso,
          createdAt: nowIso,
          updatedAt: nowIso,
          agentCoreActorIdCustomer: `CUST#${customerIdentifier}`,
          data: JSON.stringify({
            customerPhone: finalCustomerPhone,
            customerName:  collectedName || 'Guest',
            membershipTier: 'GUEST',
            cars: [],
            enrolledAt: nowIso,
            notes: 'Ad-hoc call submission — standard dispatch fees apply',
          }),
        },
      })
    );
    console.log(`[syncIncidentAndMemory] Created new GUEST profile for ${customerIdentifier}.`);
  }

  // ── 1. Check CONTACT# pointer first (prevents split incidents on mid-call AI tool call) ──
  let contactPointerItem: any = null;
  if (contactId) {
    try {
      const ptr = await ddb.send(new GetCommand({
        TableName: TABLE_NAME,
        Key: { PK: `CONTACT#${contactId}`, SK: 'INCIDENT' },
      }));
      if (ptr.Item?.incidentId) {
        const metaRes = await ddb.send(new GetCommand({
          TableName: TABLE_NAME,
          Key: { PK: `INC#${ptr.Item.incidentId}`, SK: 'METADATA' },
        }));
        if (metaRes.Item) contactPointerItem = metaRes.Item;
      }
    } catch (e) {
      console.warn('[syncIncidentAndMemory] CONTACT# pointer lookup failed:', e);
    }
  }

  // Check for existing active incident
  const activeIncQuery = await ddb.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: 'CustomerActiveIncidentIndex',
      KeyConditionExpression: 'GSI1PK = :pk AND begins_with(GSI1SK, :skPrefix)',
      ExpressionAttributeValues: {
        ':pk':       `CUST#${customerIdentifier}`,
        ':skPrefix': 'STATUS#OPEN#',
      },
      Limit: 1,
    })
  );

  let incidentId: string;
  // Prefer the pointer item (exact match for this contactId) over GSI result
  const existingItem = contactPointerItem || activeIncQuery.Items?.[0];

  // Reuse an existing incident if:
  // 1. Same vehicle plate (or plate unknown), AND
  // 2. Either still INTAKE, OR was created within the last 15 minutes (same call session)
  //    — prevents duplicate incident creation when AI calls syncIncidentAndMemory mid-call
  const existingPlate    = existingItem?.incidentPlate?.toString() || '';
  const existingStatus   = existingItem?.status?.toString() || '';
  const existingCreated  = existingItem?.createdAt?.toString() || existingItem?.recordCreatedAt?.toString() || '';
  const resolvedChannelType = resolveChannelType(channel);
  const plateMatches     = !existingPlate || existingPlate === 'UNKNOWN' || existingPlate === safePlateNumber || safePlateNumber === 'UNKNOWN';
  const isStillOpen      = !existingStatus || existingStatus === 'INTAKE' || existingStatus === '';
  // Reuse even if dispatched/resolved if it was created within the last 15 minutes (same call)
  const ageMs = existingCreated ? Date.now() - new Date(existingCreated).getTime() : Infinity;
  const isSameCallSession = ageMs < 15 * 60 * 1000; // 15 minutes

  if (existingItem && plateMatches && (isStillOpen || isSameCallSession)) {
    incidentId = (existingItem.PK as string).replace('INC#', '');
    console.log(`[syncIncidentAndMemory] Recovered existing incident ${incidentId} (plate match: ${safePlateNumber})`);
    // Update the existing incident with all fresh data from this call
    {
      const updateParts = ['updatedAt = :ts', 'languagePreference = :lang', 'channelType = :ch'];
      const exprValues: Record<string, any> = {
        ':ts':   nowIso,
        ':lang': safeLanguage,
        ':ch':   resolvedChannelType,
      };
      if (safeGeohash && safeGeohash !== 'LOCATION_REQUIRED' && safeGeohash !== 'thev0z') {
        updateParts.push('locationGeohash = :gh');
        exprValues[':gh'] = safeGeohash;
      } else if (existingItem.locationGeohash && existingItem.locationGeohash !== 'LOCATION_REQUIRED') {
        safeGeohash = String(existingItem.locationGeohash);
      }
      if (safePlateNumber !== 'UNKNOWN') {
        updateParts.push('incidentPlate = :pl');
        exprValues[':pl'] = safePlateNumber;
      }
      if (safeIncidentType !== 'UNKNOWN') {
        updateParts.push('incidentType = :it');
        exprValues[':it'] = safeIncidentType;
      }
      if (safeDescription !== 'None provided') {
        updateParts.push('incidentDescription = :desc');
        exprValues[':desc'] = safeDescription;
      }
      await ddb.send(new UpdateCommand({
        TableName: TABLE_NAME,
        Key: { PK: `INC#${incidentId}`, SK: 'METADATA' },
        UpdateExpression: `SET ${updateParts.join(', ')}`,
        ExpressionAttributeValues: exprValues,
      }));
      console.log(`[syncIncidentAndMemory] Updated existing incident ${incidentId} geohash=${safeGeohash}`);
    }
  } else {
    if (existingItem && !plateMatches) {
      console.log(`[syncIncidentAndMemory] Different plate (${safePlateNumber} vs ${existingPlate}) — creating new incident`);
    }
    // Create new incident
    incidentId = ulid();

    await ddb.send(
      new PutCommand({
        TableName: TABLE_NAME,
        Item: {
          PK: `INC#${incidentId}`,
          SK: 'METADATA',
          entityType: 'INCIDENT_METADATA',
          status:              'INTAKE',
          recordCreatedAt:     nowIso,
          createdAt:           nowIso,
          updatedAt:           nowIso,
          incidentType:        safeIncidentType,      
          incidentDescription: safeDescription,       
          customerPhone:       finalCustomerPhone,
          languagePreference:  safeLanguage,
          channelType:         resolvedChannelType,
          incidentPlate:       safePlateNumber,
          locationGeohash:     safeGeohash,
          coveredByPolicy:     isCovered,
          dispatchFeeAmount:   dispatchFee,
          paymentStatus:       isCovered
            ? 'COVERED_BY_INSURANCE'
            : 'PENDING_CUSTOMER_PAYMENT',
          GSI1PK: `CUST#${customerIdentifier}`,
          GSI1SK: `STATUS#OPEN#${nowIso}`,
          GSI4PK: 'OPS_STATUS#INTAKE',
          GSI4SK: `SEV#NORMAL#${nowIso}`,
          GSI5PK: `VEH#${safePlateNumber}`,
          GSI5SK: `STATUS#OPEN#${nowIso}`,
          agentCoreMemoryId:        AGENTCORE_MEMORY_ID,
          agentCoreActorIdCustomer: `CUST#${customerIdentifier}`,
          agentCoreActorIdVehicle:  `VEH#${safePlateNumber}`,
          agentCoreSessionId:       incidentId,
          data: JSON.stringify({
            incidentId,
            customerId:          customerIdentifier,
            customerPhone:       finalCustomerPhone,
            languagePreference:  safeLanguage,
            channelType:         resolvedChannelType,
            incidentType:        safeIncidentType,
            incidentDescription: safeDescription,
            incidentPlate:       safePlateNumber,
            locationGeohash:     safeGeohash,
            initialContactId:    contactId,
            incidentStatus:      'INTAKE',
            coveredByPolicy:     isCovered,
            dispatchFeeAmount:   dispatchFee,
            paymentStatus:       isCovered
              ? 'COVERED_BY_INSURANCE'
              : 'PENDING_CUSTOMER_PAYMENT',
            billingNotes: isCovered
              ? 'Vehicle is registered under active customer policy.'
              : 'Unregistered vehicle. Customer is liable for standard dispatch fee.',
            createdAt: nowIso,
          }),
        },
      })
    );
    console.log(`[syncIncidentAndMemory] Created incident ${incidentId} type="${safeIncidentType}" plate="${safePlateNumber}".`);

    // ── Close any orphaned WEBRTC temp incident for this contactId ────────────
    // The flow pre-call Lambda creates a temp incident (WEBRTC_xxx) before the
    // agent collects data. Once the real incident is created here, mark the temp
    // one as SUPERSEDED so the Admin UI shows only the real incident.
    if (contactId) {
      try {
        const tempId = `WEBRTC_${contactId.slice(0, 8)}`;
        // Find the temp incident by its GSI1PK (CUST#WEBRTC_xxx)
        const tempQuery = await ddb.send(new QueryCommand({
          TableName: TABLE_NAME,
          IndexName: 'CustomerActiveIncidentIndex',
          KeyConditionExpression: 'GSI1PK = :pk AND begins_with(GSI1SK, :skPrefix)',
          ExpressionAttributeValues: {
            ':pk': `CUST#${tempId}`,
            ':skPrefix': 'STATUS#OPEN#',
          },
          Limit: 1,
        }));
        const tempIncident = tempQuery.Items?.[0];
        if (tempIncident) {
          const tempIncId = (tempIncident.PK as string).replace('INC#', '');
          await ddb.send(new UpdateCommand({
            TableName: TABLE_NAME,
            Key: { PK: `INC#${tempIncId}`, SK: 'METADATA' },
            UpdateExpression: 'SET #status = :st, updatedAt = :ts, GSI1SK = :newsk',
            ExpressionAttributeNames: { '#status': 'status' },
            ExpressionAttributeValues: {
              ':st': 'SUPERSEDED',
              ':ts': nowIso,
              ':newsk': `STATUS#CLOSED#${nowIso}`,
            },
          }));
          console.log(`[syncIncidentAndMemory] Closed temp incident ${tempIncId} → superseded by ${incidentId}`);
        }
      } catch (e) {
        console.warn('[syncIncidentAndMemory] Temp incident cleanup failed (non-critical):', e);
      }
    }

    // Publish to AppSync so the Admin Dashboard receives this new incident in real time
    const APPSYNC_URL = process.env.APPSYNC_ENDPOINT;
    const APPSYNC_KEY = process.env.APPSYNC_API_KEY;
    if (APPSYNC_URL && APPSYNC_KEY) {
      try {
        await fetch(APPSYNC_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-api-key': APPSYNC_KEY },
          body: JSON.stringify({
            query: `mutation Pub($id:String!,$st:String!,$gh:String!,$eta:Int!){
              publishIncidentLiveUpdate(incidentId:$id,incidentStatus:$st,truckLocationGeohash:$gh,etaMinutes:$eta){incidentId}
            }`,
            variables: {
              id: incidentId,
              st: 'INTAKE',
              gh: safeGeohash !== 'LOCATION_REQUIRED' ? safeGeohash : 'thev0z',
              eta: 0,
            },
          }),
        });
      } catch (err) {
        console.warn('[syncIncidentAndMemory] publishIncidentLiveUpdate failed:', err);
      }
    }
  }

  // For lookup-only mode (no plate provided), return first registered car
  // so the AI can greet the customer with their known vehicle(s)
  let resolvedDefaultPlate = safePlateNumber;
  if (safePlateNumber === 'UNKNOWN' && profileRes.Item?.data) {
    try {
      let pd: any = profileRes.Item.data;
      if (typeof pd === 'string') pd = JSON.parse(pd);
      if (typeof pd === 'string') pd = JSON.parse(pd);
      const cars: string[] = Array.isArray(pd.cars) ? pd.cars : [];
      if (cars.length > 0) resolvedDefaultPlate = cars[0];
    } catch {}
  }

  await upsertContactIncidentPointer(contactId, incidentId, safeGeohash, resolvedChannelType, nowIso);

  return {
    incidentId,
    customerId:              customerIdentifier,
    customerPhone:           finalCustomerPhone,
    customerName,            
    membershipTier,          
    defaultPlate:            resolvedDefaultPlate,
    incidentType:            safeIncidentType,
    incidentDescription:     safeDescription,
    locationGeohash:         safeGeohash,
    languagePreference:      safeLanguage,
    agentCoreMemoryId:       AGENTCORE_MEMORY_ID,
    agentCoreActorIdCustomer: `CUST#${customerIdentifier}`,
    agentCoreActorIdVehicle:  `VEH#${safePlateNumber}`,
    agentCoreSessionId:      incidentId,
  };
};
