import type { Schema } from '../../data/resource';
import { GeoPlacesClient, SearchTextCommand } from '@aws-sdk/client-geo-places';
import Geohash from 'latlon-geohash';

// Initialize AWS Location Service client (new API - no Place Index needed!)
const geoPlacesClient = new GeoPlacesClient({ region: process.env.AWS_REGION || 'us-east-1' });

// Default fallback: Manama, Bahrain city center
const DEFAULT_LOCATION = {
  latitude: 26.2285,
  longitude: 50.5860,
  geohash: 'thev0z',
  address: 'Manama, Bahrain (default fallback)',
  confidence: 0
};

export const handler: Schema['geocodeLocation']['functionHandler'] = async (event) => {
  // Universal adapter: AppSync passes args in event.arguments,
  // Function URL POST passes them directly in the body (already parsed by Lambda).
  const rawArgs: any = (event as any).arguments
    ?? ((event as any).body ? (typeof (event as any).body === 'string'
        ? JSON.parse((event as any).body)
        : (event as any).body)
      : event);
  const { address, languageCode } = rawArgs;

  // Validate input
  if (!address || address.trim().length < 3) {
    console.warn('Address too short or empty, returning default location');
    return DEFAULT_LOCATION;
  }

  // ── Coordinate shortcut ───────────────────────────────────────────────────
  // If the customer provides GPS coordinates (e.g. "26.2285, 50.5860" or
  // "26.2285 50.5860" or "lat: 26.2285 long: 50.5860"), skip geocoding entirely
  // and convert directly to a geohash. Handles all common GPS formats.
  const coordMatch = address.match(
    /(?:lat(?:itude)?\s*[:=]?\s*)?(-?\d{1,3}\.\d{3,})\s*[,\s]+(?:lon(?:g(?:itude)?)?\s*[:=]?\s*)?(-?\d{1,3}\.\d{3,})/i
  );
  if (coordMatch) {
    const lat = parseFloat(coordMatch[1]);
    const lng = parseFloat(coordMatch[2]);
    if (lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) {
      const geohash = Geohash.encode(lat, lng, 6);
      console.log(`Direct coordinates detected: ${lat}, ${lng} -> ${geohash}`);
      return { latitude: lat, longitude: lng, geohash, address: `${lat}, ${lng}`, confidence: 1.0 };
    }
  }

  // Build query strategy:
  // 1. Full sentence as-is (best for POI context like "Sanabis close to Starbucks")
  // 2. Extract the landmark/POI from "close to X" or "near X" patterns as a refinement query
  // 3. Strip leading natural language prefixes for a plain address fallback
  const nearMatch = address.match(/(?:close to|near|next to|opposite|by the|behind the|in front of)\s+(.+?)(?:\s*,|$)/i);
  const nearbyLandmark = nearMatch ? nearMatch[1].trim() : null;

  const cleanAddress = address
    .replace(/^(i am at|i'm at|i am|i'm|we are at|we're at|my location is|located at|near|close to|around)\s+/i, '')
    .trim();
  const queryAddress = address.trim(); // always try the full sentence first

  try {
    
    console.log(`Geocoding address: "${queryAddress}" (original: "${address}") with language: ${languageCode || 'en'}`);

    // Use NEW AWS Location Service API (no Place Index required!)
    // SearchTextCommand is designed for free-text POI/landmark search
    // (much better for "IKEA Bahrain", "near Seef Mall", etc.)
    const command = new SearchTextCommand({
      QueryText: queryAddress,
      Language: languageCode || 'en',
      MaxResults: 1,
      // Bias toward Bahrain center
      BiasPosition: [50.5860, 26.2285],
      Filter: {
        IncludeCountries: ['BHR'],
      },
    });

    // Execute search
    const response = await geoPlacesClient.send(command);

    // Check if we got results
    if (!response.ResultItems || response.ResultItems.length === 0) {
      console.warn('No SearchText results found, trying OSM fallback');
      return await geocodeWithOSM(queryAddress);
    }

    // Extract first result
    const result = response.ResultItems[0];
    const point = result.Position;

    if (!point || point.length < 2) {
      console.error('Invalid position in result:', result);
      return await geocodeWithOSM(queryAddress);
    }

    const [longitude, latitude] = point;
    const geohash = Geohash.encode(latitude, longitude, 6);
    const formattedAddress = result.Title || result.Address?.Label || address;

    // Confidence: POI match = high, address match = medium
    const placeType = result.PlaceType as string || '';
    const confidence = placeType === 'PointOfInterest' ? 0.9
                     : placeType === 'Address' ? 0.85
                     : 0.7;

    // If result is a broad area/region AND we have a nearby landmark hint,
    // retry with just the landmark for a more precise result.
    const broadTypes = ['Region', 'SubRegion', 'Locality', 'District', 'PostalCode'];
    const isBroad = broadTypes.some(t => placeType.includes(t));
    if (isBroad && nearbyLandmark) {
      console.log(`Broad result "${formattedAddress}" (${placeType}), retrying with landmark: "${nearbyLandmark}"`);
      try {
        const landmarkCmd = new SearchTextCommand({
          QueryText: nearbyLandmark + ', Bahrain',
          Language: languageCode || 'en',
          MaxResults: 1,
          BiasPosition: [longitude, latitude], // bias toward the broad area we found
          Filter: { IncludeCountries: ['BHR'] },
        });
        const landmarkRes = await geoPlacesClient.send(landmarkCmd);
        const lm = landmarkRes.ResultItems?.[0];
        if (lm?.Position && lm.Position.length >= 2) {
          const [lmLng, lmLat] = lm.Position;
          const lmGeohash = Geohash.encode(lmLat, lmLng, 6);
          const lmAddress = lm.Title || lm.Address?.Label || nearbyLandmark;
          console.log(`Landmark refinement: ${lmAddress} -> ${lmGeohash}`);
          return { latitude: lmLat, longitude: lmLng, geohash: lmGeohash, address: lmAddress, confidence: 0.88 };
        }
      } catch (e) { console.warn('Landmark refinement failed:', e); }
    }

    // Generic result fallback to OSM
    const genericTerms = ['car park', 'parking', 'road', 'street', 'highway', 'area', 'zone'];
    const isGeneric = genericTerms.some(t => formattedAddress.toLowerCase() === t);
    if (isGeneric) {
      console.log(`Generic result ("${formattedAddress}"), trying OSM`);
      try {
        const osmResult = await geocodeWithOSM(queryAddress);
        if (osmResult.confidence > 0) return osmResult;
      } catch {}
    }

    console.log(`SearchText successful: ${formattedAddress} (${result.PlaceType}) -> ${geohash} (confidence: ${confidence})`);

    return { latitude, longitude, geohash, address: formattedAddress, confidence };

  } catch (error: any) {
    console.error('AWS Location Service error:', error.message || error);
    
    // Fall back to OpenStreetMap if AWS Location fails
    try {
      console.log('Attempting OpenStreetMap fallback...');
      return await geocodeWithOSM(queryAddress || address);
    } catch (osmError) {
      console.error('OpenStreetMap fallback failed:', osmError);
      return DEFAULT_LOCATION;
    }
  }
};

/**
 * Fallback geocoding using OpenStreetMap Nominatim
 * Only used if AWS Location Service fails
 */
async function geocodeWithOSM(address: string) {
  const response = await fetch(
    `https://nominatim.openstreetmap.org/search?` +
    `format=json&q=${encodeURIComponent(address)}, Bahrain&limit=1&countrycodes=bh`,
    {
      headers: {
        'User-Agent': 'RoadAssistanceCallCenter/1.0' // Required by Nominatim
      }
    }
  );

  const data = await response.json();

  if (data && Array.isArray(data) && data.length > 0) {
    const { lat, lon, display_name, importance } = data[0];
    const geohash = Geohash.encode(parseFloat(lat), parseFloat(lon), 6);

    return {
      latitude: parseFloat(lat),
      longitude: parseFloat(lon),
      geohash,
      address: display_name,
      confidence: importance || 0.5
    };
  }

  return DEFAULT_LOCATION;
}
