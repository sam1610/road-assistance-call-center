import { util, extensions } from '@aws-appsync/utils';

/**
 * Subscription handler for both onIncidentLiveUpdate and onAdminIncidentUpdate.
 *
 * - onIncidentLiveUpdate: called with incidentId argument → filters to that incident only
 * - onAdminIncidentUpdate: called with no arguments → receives ALL incident events
 */
export function request() {
  return { payload: null };
}

export function response(ctx) {
  // Only apply filter when incidentId argument is provided (onIncidentLiveUpdate).
  // onAdminIncidentUpdate has no arguments so ctx.args.incidentId is undefined —
  // in that case skip the filter and fan out to all Admin subscribers.
  if (ctx.args?.incidentId) {
    const filter = {
      incidentId: { eq: ctx.args.incidentId },
    };
    extensions.setSubscriptionFilter(util.transform.toSubscriptionFilter(filter));
  }
  return null;
}
