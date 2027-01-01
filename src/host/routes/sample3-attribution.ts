import { readVerifiedOwnerContext, type RouteContext } from "../route-helpers.ts";

export interface Sample3Attribution {
  readonly actor: string;
  readonly onBehalfOf: string;
  readonly recordedBy: string;
  readonly delegationRef: string;
}

/** Build the four-slot attribution after the route has checked requireOwner(). */
export function sample3Attribution(rctx: RouteContext, delegationSuffix: string): Sample3Attribution {
  const principal = readVerifiedOwnerContext(rctx)?.principalId;
  return {
    actor: principal?.trim() ? principal : "owner",
    onBehalfOf: "human:owner",
    recordedBy: "panel:http",
    delegationRef: `owner_panel:${delegationSuffix}`,
  };
}
