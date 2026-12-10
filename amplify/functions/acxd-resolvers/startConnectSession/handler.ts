import type { AppSyncResolverHandler } from 'aws-lambda';
import {
  ConnectClient,
  StartChatContactCommand,
} from '@aws-sdk/client-connect';

const connect = new ConnectClient({ region: process.env.CONNECT_REGION || 'us-east-1' });

interface StartConnectArgs {
  channel: string;
  customerIdentifier: string;
  plateNumber: string;
  locationGeohash: string;
}

export const handler: AppSyncResolverHandler<StartConnectArgs, any> = async (event) => {
  const { channel, customerIdentifier, plateNumber, locationGeohash } = event.arguments;
  const instanceId    = process.env.CONNECT_INSTANCE_ID!;
  const contactFlowId = process.env.CONNECT_CONTACT_FLOW_ID!;

  const attributes = {
    customerIdentifier: customerIdentifier || 'unknown',
    plateNumber:        plateNumber        || 'unknown',
    locationGeohash:    locationGeohash    || 'thev0z',
    channelType:        channel,
  };

  // ── CHAT ──────────────────────────────────────────────────────────────────
  // Native Web Calling (the widget's "Start a Call" button) is handled entirely
  // by the Connect Communications Widget — no Lambda or Chime SDK involvement.
  // This Lambda is now CHAT-only.
  const chatRes = await connect.send(
    new StartChatContactCommand({
      InstanceId:         instanceId,
      ContactFlowId:      contactFlowId,
      ParticipantDetails: { DisplayName: customerIdentifier || 'Customer' },
      Attributes:         attributes,
    })
  );

  return {
    contactId: chatRes.ContactId || '',
    connectionDataJson: JSON.stringify({
      ParticipantId:    chatRes.ParticipantId,
      ParticipantToken: chatRes.ParticipantToken,
    }),
  };
};
