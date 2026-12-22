import { defineAuth } from '@aws-amplify/backend';

/**
 * Cognito User Pool configuration for the Road Assistance Agentic Call Center.
 *
 * Login identifier:
 *   - Email only — verified via email OTP, zero SNS/SMS cost.
 *
 * Phone number is stored as a custom attribute (custom:phoneNumber) so the
 * system can pass it to Amazon Connect without Cognito ever sending an SMS.
 * Users enter it in their profile after sign-up; no verification step is
 * required because we verify identity via the Connect call itself.
 *
 * Custom user attributes:
 *   - custom:phoneNumber   — mutable, E.164 format e.g. +97333787388
 *     Read by App.tsx to pre-populate customerPhone state and inject into
 *     the Connect widget as HostedWidget-customerPhone.
 *   - custom:membershipTier — mutable string, max 64 characters
 *   - custom:defaultPlate   — mutable string, max 20 characters
 */
export const auth = defineAuth({
  loginWith: {
    email: true,
    // phone removed as a LOGIN mechanism — no SMS OTP sent by Cognito.
    // Phone is stored in custom:phoneNumber attribute instead.
  },
  userAttributes: {
    'custom:phoneNumber': {
      dataType: 'String',
      mutable: true,
      maxLen: 20,
    },
    'custom:membershipTier': {
      dataType: 'String',
      mutable: true,
      maxLen: 64,
    },
    'custom:defaultPlate': {
      dataType: 'String',
      mutable: true,
      maxLen: 20,
    },
  },
});
