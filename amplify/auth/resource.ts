import { referenceAuth } from '@aws-amplify/backend';

/**
 * References the existing "Amplify-RoadAssistance" Cognito User Pool
 * (us-east-1_bFWNC4WIi) instead of creating a new one.
 *
 * Using referenceAuth avoids the CloudFormation error:
 *   "Existing schema attributes cannot be modified or deleted."
 * because Amplify no longer attempts to mutate the immutable
 * UsernameAttributes property on an already-deployed User Pool.
 *
 * User Pool:  us-east-1_bFWNC4WIi  (Amplify-RoadAssistance)
 * App Client: 3onvbvqvmcr36bo4an5tilnrcm
 * Identity Pool: us-east-1:f6b6188d-7cfb-4ea6-a735-a1502dc3142f
 */
export const auth = referenceAuth({
  userPoolId: 'us-east-1_bFWNC4WIi',
  userPoolClientId: '3onvbvqvmcr36bo4an5tilnrcm',
  identityPoolId: 'us-east-1:f6b6188d-7cfb-4ea6-a735-a1502dc3142f',
  authRoleArn: 'arn:aws:iam::559846026818:role/amplify-d2r88sewah63fb-ma-amplifyAuthauthenticatedU-SMAuOoWQSAs8',
  unauthRoleArn: 'arn:aws:iam::559846026818:role/amplify-d2r88sewah63fb-ma-amplifyAuthunauthenticate-yKHEnwHj3tIb',
});
