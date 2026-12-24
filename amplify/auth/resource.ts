import { defineAuth } from '@aws-amplify/backend';

/**
 * Cognito User Pool — email-only OTP, phone stored as custom attribute.
 *
 * loginWith.phone: true is kept alongside email to match the existing pool's
 * immutable UsernameAttributes; removing it would cause a CloudFormation error.
 *
 * Phone numbers are collected in custom:phoneNumber (no SMS verification cost)
 * and passed to Amazon Connect for call routing.
 *
 * custom:phoneNumber — mutable, E.164 format, max 20 chars
 * custom:membershipTier — mutable string, max 64 chars
 * custom:defaultPlate   — mutable string, max 20 chars
 */
export const auth = defineAuth({
  loginWith: {
    email: true,
    phone: true, // must match existing pool UsernameAttributes — do not remove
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
