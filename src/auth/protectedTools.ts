import { WANTED_TOOL_NAMES } from "../wanted/wantedTools.js";

/**
 * Owner-scoped tools that require a caller-supplied MCP agent token — every tool whose
 * handler calls mcpAgentClient (see src/db/mcpAgentClient.ts). Derived directly from the
 * CallToolRequestSchema dispatch in index.ts, not from tool descriptions (some read-only
 * reference-lookup tools mention "Requires NOMADSTAYS_MCP_AGENT_TOKEN" in their description
 * text for documentation purposes but are actually just owner-scoped reads, same as the
 * write tools below — the two categories behave identically for auth purposes).
 *
 * Intentionally NOT listed (anonymous by design, call the site without a token): emailMeShortlist,
 * signupNomadStaysAccount. Keep this list in sync when adding any tool that calls mcpAgentClient's
 * token-based call().
 *
 * Used for MCP "lazy authentication" (see docs/architecture note in index.ts's /mcp handler):
 * public tools work with zero credentials; calling one of these without a valid token gets a
 * transport-level 401 + WWW-Authenticate challenge instead of a silent tool-result error, so
 * MCP clients (Claude.ai, ChatGPT) that support the OAuth flow auto-prompt the user to connect.
 */
export const PROTECTED_TOOLS = new Set([
  // Every WANTED tool, both sides (nomad 'bookings' scope, Stay Partner 'listings' scope). Spread from the
  // tool definitions themselves so a new WANTED tool can never be added without the auth challenge.
  ...WANTED_TOOL_NAMES,
  "bookStay",
  "cancelBooking",
  "confirmStayBooking",
  "createCoworkingApplication",
  "createExperienceApplication",
  "createStayApplication",
  "createStayEnquiry",
  "createStayPackage",
  "createStayRoom",
  "deleteRoomPhoto",
  "deleteStayPackage",
  "deleteStayPhoto",
  "deleteStayRoom",
  "getAdditionalInformationOptions",
  "getBookingStatus",
  "getBusinessModelOptions",
  "getCancellationOptions",
  "getCancellationPolicyOptions",
  "getCountryOptions",
  "getCoworkingApplication",
  "getCurrencyOptions",
  "getExperienceApplication",
  "getFacilityGroups",
  "getMyBusinessProfile",
  "getMyStayContacts",
  "getMyStayDetail",
  "getMyStayFacilities",
  "getMyStayOnboardingStatus",
  "getMyStayOrganisationalData",
  "getMyStayPackages",
  "getMyStayPhotos",
  "getMyStayRooms",
  "getMyStays",
  "getProductInfo",
  "getPurchaseStatus",
  "getRoomFacilityOptions",
  "getRoomTypeOptions",
  "getStayApplication",
  "getStaySupplierConnection",
  "getStayTypeOptions",
  "listCoworkingApplications",
  "listExperienceApplications",
  "listMyBookings",
  "listMyStayBookings",
  "listStayApplications",
  "purchaseProduct",
  "quoteStayBooking",
  "reorderRoomPhotos",
  "reorderStayPhotos",
  "saveCoworkingApplication",
  "saveExperienceApplication",
  "saveStayApplication",
  "submitCoworkingApplication",
  "submitExperienceApplication",
  "submitStayApplication",
  "updateHostBusinessProfile",
  "updateStayContacts",
  "updateStayDetail",
  "updateStayFacilities",
  "updateStayOrganisationalData",
  "updateStayPackage",
  "updateStayRoom",
  "updateStaySupplierConnection",
  "uploadStayPhoto",
]);

/** True if this JSON-RPC request body is a tools/call targeting a protected tool. Handles both single and batched (array) JSON-RPC bodies, per the MCP spec. */
export function requestCallsProtectedTool(body: unknown): boolean {
  const messages = Array.isArray(body) ? body : [body];
  return messages.some((msg) => {
    if (!msg || typeof msg !== "object") return false;
    const m = msg as { method?: unknown; params?: { name?: unknown } };
    return m.method === "tools/call" && typeof m.params?.name === "string" && PROTECTED_TOOLS.has(m.params.name);
  });
}
