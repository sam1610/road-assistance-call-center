import type { Schema } from '../../data/resource';
import { GeoPlacesClient, GeocodeCommand } from '@aws-sdk/client-geo-places';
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

  try {
    // Strip common natural language prefixes that confuse geocoding
    const cleanAddress = address
      .replace(/^(i('m| am)|we('re| are)|i'm at|i am at|we are at|we're at|my location is|located at|near|close to|around)\s+/i, '')
      .trim();
    const queryAddress = cleanAddress || address;
    
    console.log(`Geocoding address: "${queryAddress}" (original: "${address}") with language: ${languageCode || 'en'}`);

    // Use NEW AWS Location Service API (no Place Index required!)
    const command = new GeocodeCommand({
      QueryText: queryAddress,
      Language: languageCode || 'en', // 'en' or 'ar'
      MaxResults: 1,
      // Bias search results toward Bahrain (Manama center)
      BiasPosition: [50.5860, 26.2285], // [longitude, latitude]
      Filter: {
        IncludeCountries: ['BHR'], // Restrict to Bahrain
      },
    });

    // Execute search
    const response = await geoPlacesClient.send(command);

    // Check if we got results
    if (!response.ResultItems || response.ResultItems.length === 0) {
      console.warn('No geocoding results found, trying OpenStreetMap fallback');
      return await geocodeWithOSM(address);
    }

    // Extract first result
    const result = response.ResultItems[0];
    const point = result.Position;

    if (!point || point.length < 2) {
      console.error('Invalid geometry in result:', result);
      return await geocodeWithOSM(address);
    }

    const [longitude, latitude] = point; // AWS Location returns [lon, lat]

    // Generate 6-character geohash
    const geohash = Geohash.encode(latitude, longitude, 6);

    // Extract formatted address
    const formattedAddress = result.Title || result.Address?.Label || address;

    // Calculate confidence (new API uses different scoring)
    const confidence = result.MapView ? 0.9 : 0.7;

    // If result is too generic (just "Car Park", "Parking", "Road"), try OSM for better accuracy
    const genericTerms = ['car park', 'parking', 'road', 'street', 'highway', 'area', 'zone'];
    const isGeneric = genericTerms.some(t => formattedAddress.toLowerCase() === t);
    
    if (isGeneric) {
      console.log(`AWS result too generic ("${formattedAddress}"), trying OSM for better accuracy`);
      try {
        const osmResult = await geocodeWithOSM(queryAddress);
        if (osmResult.confidence > 0) return osmResult;
      } catch {}
    }

    console.log(`Geocoding successful: ${formattedAddress} -> ${geohash} (confidence: ${confidence})`);

    return {
      latitude,
      longitude,
      geohash,
      address: formattedAddress,
      confidence
    };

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
