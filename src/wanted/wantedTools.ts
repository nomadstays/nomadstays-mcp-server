/**
 * WANTED tools, for both sides of the marketplace.
 *
 * WANTED turns booking around: a nomad posts what they want (area, dates, budget), Stay Partners whose Stays
 * could host them send offers, and the nomad picks one and pays. These tools let an AI agent do either side
 * on the caller's behalf, with exactly the powers (no more, no less) the person has on nomadstays.com.
 *
 *   Nomad side         -> "bookings" scope  -> site Controllers/McpWantedRequestApiController.cs
 *   Stay Partner side  -> "listings" scope  -> site Controllers/McpWantedStayApiController.cs
 *
 * All of it is gated on the site's Wanted:Enabled flag: while WANTED is hidden the site answers 404 and every
 * tool here fails with "Request failed with status 404". That is expected, not a bug.
 *
 * Kept out of index.ts, which is already very large; index.ts lists WANTED_TOOLS and hands any tool in
 * WANTED_TOOL_NAMES to runWantedTool().
 *
 * Hard rules the descriptions repeat, because agents act on the description alone:
 *   - The agent never touches card data and never marks anything paid. acceptWantedOffer returns a
 *     checkoutUrl the member pays on themselves; getBookingStatus confirms it afterwards.
 *   - Anything irreversible (accepting terms, cancelling) needs the person's explicit yes, sent as a flag the
 *     site also checks.
 *   - A partner prices an offer as the NET they want to receive. The nomad's total is derived by the site.
 */

import { mcpAgentClient } from "../db/mcpAgentClient.js";

type Args = Record<string, unknown>;

interface ToolDef {
  name: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, unknown>; required: string[] };
  annotations: Record<string, unknown>;
}

const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

const NOMAD = "Requires the 'bookings' scope. ";
const PARTNER = "Requires the 'listings' scope (a Stay Partner's account). ";

const messageNote =
  "Messages are screened: emails, phone numbers, links and social handles are removed or the message is withheld " +
  "until a booking is paid, so the conversation stays on Nomad Stays. Relay a withheld message's explanation to the person; do not try to reword it around the screening.";

export const WANTED_TOOLS: ToolDef[] = [
  // ───────────────────────── Nomad side ─────────────────────────
  {
    name: "getWantedReferenceData",
    description:
      NOMAD +
      "Everything needed to fill in a WANTED request: the countries WANTED can serve (countryId), currencies (currencyId), stay types, " +
      "the room amenities a request may name (amenityId), the limits, and the sharing notice (version + text) that must be shown to the " +
      "member before an advert is shared publicly. Call this first, before createWantedRequest.",
    inputSchema: { type: "object", properties: {}, required: [] },
    annotations: { title: "Get WANTED Reference Data", ...READ },
  },
  {
    name: "createWantedRequest",
    description:
      NOMAD +
      "Post a WANTED request for the member: tell Nomad Stays roughly where, when, for how long and for how much, and Stay Partners nearby send offers. " +
      "Ask the member for anything missing (area, check-in date, nights, guests, and a budget range for the WHOLE stay, which is required). " +
      "countryId and budgetCurrencyId come from getWantedReferenceData; the pin (lat/lng) is where they want to be, it is stored for matching and never published. " +
      "area is a short public name like 'Lisbon', never an address. Sharing: by default the advert is also posted publicly, so first show the member " +
      "sharingNotice.text from getWantedReferenceData and, if they agree, send sharingNotice.version as sharingNoticeVersion; or set publicSharing to false " +
      "and it is shown only to partners already on Nomad Stays. Pass an idempotencyKey so a retry never posts twice. Only post a request the member asked for. " +
      "Some countries are not available yet: the result then says so (nextAction: not_available_yet); relay it and stop.",
    inputSchema: {
      type: "object",
      properties: {
        lat: { type: "number", description: "Latitude of the dropped pin" },
        lng: { type: "number", description: "Longitude of the dropped pin" },
        radiusKm: { type: "number", description: "How far from the pin the member would stay, 1-200 km (default 10)" },
        countryId: { type: "number", description: "From getWantedReferenceData.countries" },
        area: { type: "string", description: "Short public area name, e.g. 'Lisbon'. Never an exact address." },
        checkInDate: { type: "string", description: "Preferred arrival date, YYYY-MM-DD, today or later" },
        flexDays: { type: "number", description: "How many days either side the arrival can move, 0-30 (default 0)" },
        nights: { type: "number", description: "Length of stay in nights, 1-365" },
        guests: { type: "number", description: "Number of guests (default 1)" },
        stayTypeId: { type: "number", description: "Optional kind of place, from getWantedReferenceData.stayTypes" },
        budgetMin: { type: "number", description: "Lowest total the member would pay for the whole stay" },
        budgetMax: { type: "number", description: "Most the member would pay for the whole stay" },
        budgetCurrencyId: { type: "number", description: "Currency of the budget, from getWantedReferenceData.currencies. The member is charged in this currency." },
        mustHaveAmenityIds: { type: "array", items: { type: "number" }, description: "Amenity ids the stay must have (e.g. Wi-Fi, desk)" },
        niceToHaveAmenityIds: { type: "array", items: { type: "number" }, description: "Amenity ids that are nice to have" },
        publicSharing: { type: "boolean", description: "Share the advert publicly to reach more partners (default true). False keeps it to partners already on Nomad Stays." },
        sharingNoticeVersion: { type: "string", description: "Required when publicSharing is true: sharingNotice.version from getWantedReferenceData, sent only after the member has been shown the notice text" },
        idempotencyKey: { type: "string", description: "Any unique string for this request; a retry with the same key returns the original" },
      },
      required: ["lat", "lng", "countryId", "area", "checkInDate", "nights", "budgetMin", "budgetMax", "budgetCurrencyId"],
    },
    annotations: { title: "Post a WANTED Request", ...WRITE },
  },
  {
    name: "listMyWantedRequests",
    description:
      NOMAD +
      "List the member's own WANTED requests, newest first, each with its status, how many live offers it has, a bookingPnr once booked, and a nextAction " +
      "(await_offers, review_offers, booked, booking_cancelled, closed). Call this at the start of a session and surface any request with offers waiting.",
    inputSchema: { type: "object", properties: {}, required: [] },
    annotations: { title: "List My WANTED Requests", ...READ },
  },
  {
    name: "getMyWantedRequest",
    description: NOMAD + "One of the member's own WANTED requests in full: area, dates, budget, amenities, status, live offers and nextAction. Only the member's own requests are ever returned.",
    inputSchema: { type: "object", properties: { requestId: { type: "number", description: "The requestId from createWantedRequest or listMyWantedRequests" } }, required: ["requestId"] },
    annotations: { title: "Get My WANTED Request", ...READ },
  },
  {
    name: "closeWantedRequest",
    description:
      NOMAD +
      "Withdraw one of the member's open WANTED requests. Its live offers are withdrawn too (the partners are not penalised) and conversations close. " +
      "Only call this when the member has asked to withdraw it. It does not cancel a paid booking: use getWantedCancellationOptions / cancelWantedBooking for that.",
    inputSchema: { type: "object", properties: { requestId: { type: "number", description: "The request to withdraw" } }, required: ["requestId"] },
    annotations: { title: "Withdraw a WANTED Request", ...DESTRUCTIVE },
  },
  {
    name: "listWantedOffers",
    description:
      NOMAD +
      "The live offers on one of the member's requests, cheapest first by what the member would pay. Each has bidId, the Stay (a Limited Listing keeps its anonymous name), " +
      "city, room, Wi-Fi download speed, the partner's offered price and youPay, the amount in the member's own currency that the card is charged (the same figure when the offer is already in their currency; null only if no exchange rate is available), " +
      "when it expires and a threadId if there is a conversation. Also returns questions: partners who asked something without offering. Present the offers, " +
      "say when each expires, and mention unread messages. To take one, use acceptWantedOffer.",
    inputSchema: { type: "object", properties: { requestId: { type: "number", description: "The member's request" } }, required: ["requestId"] },
    annotations: { title: "List Offers on My WANTED Request", ...READ },
  },
  {
    name: "acceptWantedOffer",
    description:
      NOMAD +
      "Accept one offer. This holds the room and returns a checkoutUrl; NOTHING is charged and the booking does not exist until the member opens checkoutUrl in a browser and pays " +
      "(you cannot pay for them). Before calling: show the member the offer (Stay, room, dates, price in their currency) and the WANTED terms, including the cancellation terms " +
      "in clause 23 of the Terms and Conditions (cancelling after booking costs 50% of what they paid, at least USD 150), and get their explicit agreement; then send acceptTerms: true. " +
      "After they pay, call getMyWantedRequest (status becomes Accepted and bookingPnr appears) to confirm it; getBookingStatus with the bookingPnr also works.The hold lapses by itself if they never pay, and the other offers stay open until they do. " +
      "If the offer was taken or withdrawn meanwhile, the result says so: choose another with listWantedOffers.",
    inputSchema: {
      type: "object",
      properties: {
        bidId: { type: "number", description: "The bidId of the offer, from listWantedOffers" },
        acceptTerms: { type: "boolean", description: "Must be true, and only once the member has seen the WANTED terms and agreed" },
      },
      required: ["bidId", "acceptTerms"],
    },
    annotations: { title: "Accept a WANTED Offer", ...DESTRUCTIVE },
  },
  {
    name: "getWantedMessages",
    description:
      NOMAD +
      "Read the conversation with one partner about the member's request, and mark it read. Partners are anonymous until they offer or ask. After the booking is paid, contact details may be shared there. " +
      messageNote,
    inputSchema: { type: "object", properties: { threadId: { type: "number", description: "The threadId from listWantedOffers (an offer's threadId, or a question's)" } }, required: ["threadId"] },
    annotations: { title: "Read WANTED Messages", ...READ },
  },
  {
    name: "sendWantedMessage",
    description:
      NOMAD +
      "Send a message to a partner on the member's behalf: reply on an existing conversation (threadId), or open one about an offer (bidId). Send exactly what the member wants to say. " +
      messageNote,
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "number", description: "Reply on this conversation (from listWantedOffers). Use this OR bidId." },
        bidId: { type: "number", description: "Ask about this offer, opening the conversation if needed. Use this OR threadId." },
        message: { type: "string", description: "The message, up to 2000 characters" },
      },
      required: ["message"],
    },
    annotations: { title: "Send a WANTED Message", ...WRITE },
  },
  {
    name: "getWantedCancellationOptions",
    description:
      NOMAD +
      "For a booking the member made by accepting a WANTED offer: can it still be cancelled online, and what would it cost? Returns canCancel, whyNot, the total paid, the fee Nomad Stays keeps " +
      "(50% of what they paid, at least USD 150, never more than they paid) and the refund. Always call this before cancelWantedBooking and tell the member the figures. " +
      "Use this, not getCancellationOptions, for WANTED bookings. Only bookings before check-in can be cancelled online.",
    inputSchema: { type: "object", properties: { pnr: { type: "string", description: "The bookingPnr from acceptWantedOffer or listMyWantedRequests" } }, required: ["pnr"] },
    annotations: { title: "Check WANTED Cancellation Cost", ...READ },
  },
  {
    name: "cancelWantedBooking",
    description:
      NOMAD +
      "Cancel the member's own paid WANTED booking. Cancelling can't be undone and the member forfeits the fee shown by getWantedCancellationOptions. Only call this after you have told them " +
      "exactly what they lose and get back and they have explicitly said they want to cancel; send confirm: true and their reason (at least 10 characters; the partner is told it). " +
      "The refund goes back to their card, usually within 5-10 business days.",
    inputSchema: {
      type: "object",
      properties: {
        pnr: { type: "string", description: "The booking reference to cancel" },
        confirm: { type: "boolean", description: "Must be true, and only once the member has explicitly agreed to cancel and lose the fee" },
        reason: { type: "string", description: "Why they are cancelling, at least 10 characters" },
      },
      required: ["pnr", "confirm", "reason"],
    },
    annotations: { title: "Cancel a WANTED Booking", ...DESTRUCTIVE },
  },

  // ───────────────────── Stay Partner side ─────────────────────
  {
    name: "listWantedRequestsForMyStays",
    description:
      PARTNER +
      "The open WANTED requests the partner's Stays could host: first those near their Stays (nearYourStays), then public requests elsewhere (otherRegions). " +
      "Each shows the area, dates (with flexibility), nights, guests, the nomad's total budget, how many offers it already has, and which of the partner's Stays could offer " +
      "(canOfferWith, with alreadyOffered). The nomad's name, contact details and exact pin are never shown. Also returns myStays (with room ids, and canOffer / cannotOfferReason) " +
      "and hasCardOnFile: offers are refused until the partner has added a payment card in their browser. Pricing: the partner sends the NET they want to receive for the whole stay and the nomad pays that divided by 0.88.",
    inputSchema: { type: "object", properties: {}, required: [] },
    annotations: { title: "List WANTED Requests for My Stays", ...READ },
  },
  {
    name: "placeWantedOffer",
    description:
      PARTNER +
      "Make an offer on a WANTED request from one of the partner's own Stays, or lower the Stay's existing live offer on it (raising is not allowed: withdraw and offer again). " +
      "netAmount is the NET the partner wants to receive for the whole stay, in the currency of their Stay unless currencyId says otherwise; the nomad pays that divided by 0.88 (the result shows nomadPays). " +
      "Agree the price with the partner before sending it: an offer is a binding promise to host at that price for 7 days, and if the nomad accepts and pays, the partner owes the stay (cancelling costs them a fee). " +
      "If a card is not on file the result says add_card and gives cardUrl: only the partner can add one, in their browser. Name roomId so the nomad knows which room is held.",
    inputSchema: {
      type: "object",
      properties: {
        requestId: { type: "number", description: "From listWantedRequestsForMyStays" },
        stayId: { type: "number", description: "One of the partner's own Stays that canOffer" },
        roomId: { type: "number", description: "The room being held, from myStays[].rooms" },
        netAmount: { type: "number", description: "The NET amount the partner wants to receive for the whole stay" },
        currencyId: { type: "number", description: "Optional currency (see getCurrencyOptions). Defaults to the Stay's own." },
        note: { type: "string", description: "Optional note to the nomad, up to 500 characters. No contact details." },
        autoRenew: { type: "boolean", description: "Renew the offer for another 7 days when it lapses, until the nomad decides (default false)" },
      },
      required: ["requestId", "stayId", "netAmount"],
    },
    annotations: { title: "Make a WANTED Offer", ...WRITE },
  },
  {
    name: "listMyWantedOffers",
    description:
      PARTNER +
      "The partner's offers on WANTED requests: live, accepted (booked) and cancelled, newest first, each with what the partner receives, what the nomad pays, " +
      "status, when it expires, whether the nomad has seen it, the bookingPnr once booked, whether canCancelBooking, and the conversation threadId with unreadMessages. " +
      "Call this at the start of a session and surface unread messages and newly accepted offers.",
    inputSchema: { type: "object", properties: {}, required: [] },
    annotations: { title: "List My WANTED Offers", ...READ },
  },
  {
    name: "withdrawWantedOffer",
    description: PARTNER + "Withdraw one of the partner's live offers. No penalty. Only for an offer that has not been accepted: a paid booking is cancelled with cancelWantedBookingAsPartner instead.",
    inputSchema: { type: "object", properties: { bidId: { type: "number", description: "The bidId from listMyWantedOffers" } }, required: ["bidId"] },
    annotations: { title: "Withdraw a WANTED Offer", ...DESTRUCTIVE },
  },
  {
    name: "getWantedCardStatus",
    description:
      PARTNER +
      "Whether the partner has the payment card WANTED requires before any offer, and where to add one (cardUrl). Read-only: a card can only be added in the browser, " +
      "where the partner enters it at the payment provider's own form. It is only charged if the partner cancels an accepted booking.",
    inputSchema: { type: "object", properties: {}, required: [] },
    annotations: { title: "Check WANTED Card on File", ...READ },
  },
  {
    name: "listWantedPartnerConversations",
    description: PARTNER + "Every WANTED conversation on the partner's Stays (offers they made and questions they asked), with unread counts, newest activity first.",
    inputSchema: { type: "object", properties: {}, required: [] },
    annotations: { title: "List WANTED Conversations", ...READ },
  },
  {
    name: "getWantedPartnerMessages",
    description: PARTNER + "Read one WANTED conversation with a nomad and mark it read. The nomad stays anonymous until a booking is paid. " + messageNote,
    inputSchema: { type: "object", properties: { threadId: { type: "number", description: "From listWantedPartnerConversations or listMyWantedOffers" } }, required: ["threadId"] },
    annotations: { title: "Read WANTED Partner Messages", ...READ },
  },
  {
    name: "sendWantedPartnerMessage",
    description:
      PARTNER +
      "Message a nomad about a WANTED request on the partner's behalf. Use threadId to reply on an existing conversation; bidId to write about one of the partner's own offers; " +
      "or requestId + stayId to ask a question BEFORE offering (for example whether the dates are flexible). Send exactly what the partner wants to say. " + messageNote,
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "number", description: "Reply on this conversation. Use this, or bidId, or requestId + stayId." },
        bidId: { type: "number", description: "Write about this offer of the partner's" },
        requestId: { type: "number", description: "With stayId: ask a question before making an offer" },
        stayId: { type: "number", description: "With requestId: the partner's own Stay asking" },
        message: { type: "string", description: "The message, up to 2000 characters" },
      },
      required: ["message"],
    },
    annotations: { title: "Send a WANTED Partner Message", ...WRITE },
  },
  {
    name: "getWantedPartnerCancellationOptions",
    description:
      PARTNER +
      "For a paid WANTED booking on one of the partner's Stays: can it still be cancelled online, and what happens if the partner cancels? The nomad is refunded in full; the partner is charged " +
      "50% of the booking total (at least USD 150) to their card on file; the booked room type is blocked on Nomad Stays for those dates; repeated cancellations can lead to removal from WANTED. " +
      "Always call this before cancelWantedBookingAsPartner and tell the partner the figures.",
    inputSchema: { type: "object", properties: { pnr: { type: "string", description: "The bookingPnr from listMyWantedOffers" } }, required: ["pnr"] },
    annotations: { title: "Check WANTED Partner Cancellation Cost", ...READ },
  },
  {
    name: "cancelWantedBookingAsPartner",
    description:
      PARTNER +
      "Cancel a paid WANTED booking as the Stay Partner. Money moves and it can't be undone: the nomad is refunded in full and the partner is charged the fee shown by " +
      "getWantedPartnerCancellationOptions. Only call this after you have told the partner exactly what happens and they have explicitly said they want to cancel; " +
      "send confirm: true and their reason (at least 10 characters; the nomad is told it).",
    inputSchema: {
      type: "object",
      properties: {
        pnr: { type: "string", description: "The booking reference to cancel" },
        confirm: { type: "boolean", description: "Must be true, and only once the partner has explicitly agreed to cancel and pay the fee" },
        reason: { type: "string", description: "Why the partner is cancelling, at least 10 characters" },
      },
      required: ["pnr", "confirm", "reason"],
    },
    annotations: { title: "Cancel a WANTED Booking as the Partner", ...DESTRUCTIVE },
  },
];

export const WANTED_TOOL_NAMES: ReadonlySet<string> = new Set(WANTED_TOOLS.map((t) => t.name));

// ── Argument helpers ────────────────────────────────────────────────────────

function requireId(tool: string, args: Args, key: string): number {
  const n = Number(args[key]);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`Tool '${tool}' requires a numeric '${key}'`);
  return n;
}

function optionalNumber(args: Args, key: string): number | undefined {
  return args[key] != null && args[key] !== "" ? Number(args[key]) : undefined;
}

function optionalString(args: Args, key: string): string | undefined {
  return args[key] != null ? String(args[key]) : undefined;
}

function requireString(tool: string, args: Args, key: string): string {
  const s = args[key] != null ? String(args[key]) : "";
  if (!s.trim()) throw new Error(`Tool '${tool}' requires '${key}'`);
  return s;
}

function requireConfirm(tool: string, args: Args, what: string): void {
  if (args.confirm !== true) {
    throw new Error(
      `Tool '${tool}' requires confirm: true. ${what} Tell the person exactly what will happen, and only call this once they have explicitly agreed.`,
    );
  }
}

/** MCP structuredContent must be an object, and several WANTED endpoints answer with a list. */
export function asStructured(result: unknown): Record<string, unknown> {
  return result !== null && typeof result === "object" && !Array.isArray(result)
    ? (result as Record<string, unknown>)
    : { result: result ?? null };
}

// ── Dispatch ────────────────────────────────────────────────────────────────

/** Runs one WANTED tool. Throws on bad arguments or when the site refuses; index.ts wraps the message. */
export async function runWantedTool(name: string, args: Args = {}): Promise<unknown> {
  const c = mcpAgentClient;

  switch (name) {
    // Nomad
    case "getWantedReferenceData":
      return c.getWantedReference();

    case "createWantedRequest": {
      const body: Record<string, unknown> = {
        lat: Number(args.lat),
        lng: Number(args.lng),
        radiusKm: optionalNumber(args, "radiusKm"),
        countryId: requireId(name, args, "countryId"),
        area: requireString(name, args, "area"),
        checkInDate: requireString(name, args, "checkInDate"),
        flexDays: optionalNumber(args, "flexDays"),
        nights: requireId(name, args, "nights"),
        guests: optionalNumber(args, "guests"),
        stayTypeId: optionalNumber(args, "stayTypeId"),
        budgetMin: optionalNumber(args, "budgetMin"),
        budgetMax: optionalNumber(args, "budgetMax"),
        budgetCurrencyId: optionalNumber(args, "budgetCurrencyId"),
        mustHaveAmenityIds: Array.isArray(args.mustHaveAmenityIds) ? args.mustHaveAmenityIds.map(Number) : undefined,
        niceToHaveAmenityIds: Array.isArray(args.niceToHaveAmenityIds) ? args.niceToHaveAmenityIds.map(Number) : undefined,
        publicSharing: typeof args.publicSharing === "boolean" ? args.publicSharing : undefined,
        sharingNoticeVersion: optionalString(args, "sharingNoticeVersion"),
        idempotencyKey: optionalString(args, "idempotencyKey"),
      };
      if (!Number.isFinite(body.lat as number) || !Number.isFinite(body.lng as number)) {
        throw new Error("Tool 'createWantedRequest' requires numeric 'lat' and 'lng' (the dropped pin)");
      }
      return c.createWantedRequest(body);
    }

    case "listMyWantedRequests":
      return c.listMyWantedRequests();
    case "getMyWantedRequest":
      return c.getMyWantedRequest(requireId(name, args, "requestId"));
    case "closeWantedRequest":
      return c.closeWantedRequest(requireId(name, args, "requestId"));
    case "listWantedOffers":
      return c.listWantedOffers(requireId(name, args, "requestId"));

    case "acceptWantedOffer": {
      const bidId = requireId(name, args, "bidId");
      if (args.acceptTerms !== true) {
        throw new Error(
          "Tool 'acceptWantedOffer' requires acceptTerms: true. Show the member the offer and the WANTED terms (including the cancellation terms), and only call this once they have explicitly agreed.",
        );
      }
      return c.acceptWantedOffer(bidId, { acceptTerms: true });
    }

    case "getWantedMessages":
      return c.getWantedMessages(requireId(name, args, "threadId"));

    case "sendWantedMessage": {
      const message = requireString(name, args, "message");
      if (args.threadId != null) return c.replyWantedThread(requireId(name, args, "threadId"), message);
      if (args.bidId != null) return c.messageWantedOffer(requireId(name, args, "bidId"), message);
      throw new Error("Tool 'sendWantedMessage' requires 'threadId' (to reply) or 'bidId' (to ask about an offer)");
    }

    case "getWantedCancellationOptions":
      return c.getWantedCancellation(requireString(name, args, "pnr"));
    case "cancelWantedBooking": {
      const pnr = requireString(name, args, "pnr");
      requireConfirm(name, args, "Cancelling a WANTED booking can't be undone and the member forfeits a fee.");
      return c.cancelWantedBooking(pnr, { confirm: true, reason: optionalString(args, "reason") });
    }

    // Stay Partner
    case "listWantedRequestsForMyStays":
      return c.listWantedRequestsForMyStays();

    case "placeWantedOffer": {
      const netAmount = Number(args.netAmount);
      if (!Number.isFinite(netAmount) || netAmount <= 0) {
        throw new Error("Tool 'placeWantedOffer' requires a positive 'netAmount': the amount the partner wants to receive for the whole stay");
      }
      return c.placeWantedOffer(requireId(name, args, "requestId"), {
        stayId: requireId(name, args, "stayId"),
        roomId: optionalNumber(args, "roomId"),
        netAmount,
        currencyId: optionalNumber(args, "currencyId"),
        note: optionalString(args, "note"),
        autoRenew: typeof args.autoRenew === "boolean" ? args.autoRenew : undefined,
      });
    }

    case "listMyWantedOffers":
      return c.listMyWantedOffers();
    case "withdrawWantedOffer":
      return c.withdrawWantedOffer(requireId(name, args, "bidId"));
    case "getWantedCardStatus":
      return c.getWantedCardStatus();
    case "listWantedPartnerConversations":
      return c.listWantedPartnerConversations();
    case "getWantedPartnerMessages":
      return c.getWantedPartnerMessages(requireId(name, args, "threadId"));

    case "sendWantedPartnerMessage": {
      const message = requireString(name, args, "message");
      if (args.threadId != null) return c.replyWantedPartnerThread(requireId(name, args, "threadId"), message);
      if (args.bidId != null) return c.messageWantedPartnerOffer(requireId(name, args, "bidId"), message);
      if (args.requestId != null || args.stayId != null) {
        return c.askWantedNomad(requireId(name, args, "requestId"), { stayId: requireId(name, args, "stayId"), message });
      }
      throw new Error("Tool 'sendWantedPartnerMessage' requires 'threadId', 'bidId', or 'requestId' + 'stayId'");
    }

    case "getWantedPartnerCancellationOptions":
      return c.getWantedPartnerCancellation(requireString(name, args, "pnr"));
    case "cancelWantedBookingAsPartner": {
      const pnr = requireString(name, args, "pnr");
      requireConfirm(name, args, "Cancelling a WANTED booking can't be undone: the nomad is refunded and the partner is charged a fee.");
      return c.cancelWantedBookingAsPartner(pnr, { confirm: true, reason: optionalString(args, "reason") });
    }

    default:
      throw new Error(`Unknown WANTED tool: ${name}`);
  }
}
