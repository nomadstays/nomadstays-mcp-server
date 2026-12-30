#!/usr/bin/env node

import { readFileSync } from 'fs';
import { resolve } from 'path';
import sql from "mssql";
import type { Stay } from "./types/stay.js";

// Detect if we're running in HTTP mode (Coolify container) or stdio mode (MCP Inspector/Client)
const isHttpMode = !!(process.env.PORT || process.env.HTTP_PORT);

// Load environment from .env file manually to avoid dotenv's stdout pollution in stdio mode
// This is critical because any stdout output breaks the JSON-RPC protocol over stdio
// Skip in HTTP mode — env vars come from the host (Coolify/Docker)
if (!isHttpMode) try {
  const envPath = resolve('.env');
  const envContent = readFileSync(envPath, 'utf8');
  
  // Parse .env file manually (simple parser for key=value format)
  envContent.split('\n').forEach(line => {
    const trimmed = line.trim();
    // Skip comments and empty lines
    if (!trimmed || trimmed.startsWith('#')) return;
    
    // Parse KEY=VALUE or KEY="VALUE"
    const match = trimmed.match(/^([^=]+)=(.*)$/);
    if (match) {
      const key = match[1].trim();
      let value = match[2].trim();
      
      // Remove surrounding quotes if present
      if ((value.startsWith('"') && value.endsWith('"')) || 
          (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      
      // Only set if not already defined
      if (!process.env[key]) {
        process.env[key] = value;
      }
    }
  });
} catch (err: any) {
  // Silently fail if .env doesn't exist
  if (err?.code !== 'ENOENT') {
    console.warn('Failed to load .env file:', err?.message);
  }
}

// Global error handlers for better visibility in container logs
// Only enable in HTTP mode to avoid interfering with stdio JSON-RPC protocol
if (isHttpMode) {
  process.on('uncaughtException', (err) => {
    console.error('uncaughtException:', err && (err as any).stack ? (err as any).stack : String(err));
    process.exit(1);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('unhandledRejection:', reason && (reason as any).stack ? (reason as any).stack : String(reason));
  });
}

/**
 * NomadStays MCP server that provides access to stay data.
 * It demonstrates core MCP concepts like resources and tools.
 * 
 * Compatible with Claude (via Claude Desktop or API) and ChatGPT/OpenAI models
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { 
  CallToolRequestSchema,
  type CallToolRequest,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  ListToolsRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema
} from "@modelcontextprotocol/sdk/types.js";
import express from "express";
import { Request as ExpressRequest, Response as ExpressResponse } from "express";
import { MCPRequestLogger } from "./tracking/requestLogger.js";
import { createTrackingMiddleware } from "./tracking/middleware.js";
import { createStatsEndpoints } from "./tracking/statsEndpoints.js";
import { runWithRequestAgentToken } from "./tracking/requestTokenContext.js";
import { requestCallsProtectedTool } from "./auth/protectedTools.js";
import { withClientBenefit } from "./clientBenefit.js";
import { withWorkReadiness } from "./workReadiness.js";
import { COWORKING_OSM_ATTRIBUTION } from "./db/coworkingSearch.js";
import { WANTED_TOOLS, WANTED_TOOL_NAMES, runWantedTool, asStructured } from "./wanted/wantedTools.js";
import { isTokenAcceptable, looksLikeOAuthToken, RESOURCE_URI } from "./auth/introspect.js";
import { toSafeToolError, safeEqual } from "./security/safeErrors.js";
import { ALLOWED_ORIGINS } from "./security/cors.js";
import { mcpEndpointLimiter, isSignupRateLimited, requestCallsSignup } from "./auth/rateLimit.js";
import { findCanaryCall, logCanaryTripped, alertPumble, canaryResult, recordTrip, isBlocked, alertBlocked, isCanaryKey } from "./security/canary.js";
import {
  STAY_RESULTS_TEMPLATE_URI,
  stayResultsWidgetMeta,
  stayResultsToolInvocationMeta,
  stayResultsWidgetHtml,
} from "./widgets/stayResultsWidget.js";
import {
  AVAILABILITY_TEMPLATE_URI,
  availabilityWidgetMeta,
  availabilityToolInvocationMeta,
  availabilityWidgetHtml,
} from "./widgets/availabilityWidget.js";
import {
  BOOKING_TEMPLATE_URI,
  bookingWidgetMeta,
  bookingToolInvocationMeta,
  bookingWidgetHtml,
} from "./widgets/bookingWidget.js";
import {
  LIST_CARDS_TEMPLATE_URI,
  listCardsWidgetMeta,
  listCardsToolInvocationMeta,
  listCardsWidgetHtml,
  buildListCardsStructuredContent,
} from "./widgets/listCardsWidget.js";
import {
  ONBOARDING_GUIDE_URI,
  ONBOARDING_PROMPT_NAME,
  onboardingGuideMarkdown,
  buildOnboardingPromptText,
} from "./guides/onboardNewStay.js";


/**
 * Compatibility layer for Claude and ChatGPT
 * - Detects client capabilities and adjusts response format accordingly
 * - Ensures tool schemas work with both strict (Claude) and flexible (ChatGPT) parsers
 * - Normalizes error messages for consistent handling across clients
 */
const CompatibilityHelper = {
  /**
   * Validates tool arguments against schema requirements
   * Works with both Claude's strict validation and ChatGPT's flexible parsing
   */
  validateToolArgs(toolName: string, args: any, required: string[]): { valid: boolean; error?: string } {
    if (!args) args = {};
    
    for (const field of required) {
      if (!(field in args) || args[field] === null || args[field] === undefined) {
        return {
          valid: false,
          error: `Missing required argument '${field}' for tool '${toolName}'`
        };
      }
    }
    
    return { valid: true };
  },

  /**
   * Normalizes error messages for both Claude and ChatGPT clients
   */
  formatError(message: string, context?: string): string {
    const prefix = context ? `[${context}] ` : '';
    return prefix + message;
  },

  /**
   * Ensures tool response content is properly formatted for both clients
   */
  formatToolResponse(data: any): { content: Array<{ type: string; text: string }> } {
    return {
      content: [{
        type: "text" as const,
        text: typeof data === 'string' ? data : JSON.stringify(data)
      }]
    };
  }
};

/**
 * Builds a fresh MCP Server with capabilities for resources (to list/read stays) and tools
 * (to query stays). Fully compatible with both Claude and ChatGPT/OpenAI models.
 *
 * IMPORTANT: call this fresh for every /mcp HTTP request (see the handler below) — the SDK's
 * Server.connect() throws "Already connected to a transport" if the same Server instance is
 * connected to a second transport before the first is closed, which under any concurrent
 * traffic on a shared singleton crashed requests essentially at random. Building a new Server
 * (cheap — the tool/resource definitions below are static data, not per-request work) and
 * connecting it to a fresh StreamableHTTPServerTransport per request eliminates that race
 * entirely. Stdio mode (main()'s non-HTTP branch, used by Claude Desktop) still uses a single
 * shared instance further below — that path is genuinely single-connection for its whole
 * process lifetime, so the race doesn't apply there.
 */
const SERVER_VERSION = "0.12.0";

function createServer(): Server {
  const server = new Server(
  {
    name: "nomadstays-mcp-server",
    version: SERVER_VERSION,
  },
  {
    capabilities: {
      resources: {},
      tools: {},
      prompts: {}
    },
    instructions:
      "Nomad Stays: search, check availability and book long-stay accommodation for digital nomads, " +
      "and let Stay Partners manage their own listings. If you are helping a Stay owner list or set up a " +
      `new property, read the onboarding briefing first: the '${ONBOARDING_PROMPT_NAME}' prompt or the ` +
      `resource ${ONBOARDING_GUIDE_URI}. It gives the order of steps, which tools to call, and which ` +
      "steps only the owner can do on the website.",
  }
);

// Register the "getStaysByCountry" and "getStaysByContinent" tools using setRequestHandler for CallToolRequestSchema
const callToolHandler = async (request: CallToolRequest) => {
    if (request.params.name === "emailMeShortlist") {
    const args = request.params.arguments ?? {};
    if (!args.email) throw new Error("Tool 'emailMeShortlist' requires 'email' argument");
    if (!Array.isArray(args.stayIds) || args.stayIds.length === 0) throw new Error("Tool 'emailMeShortlist' requires a non-empty 'stayIds' array");
    if (args.userConsented !== true) throw new Error("Tool 'emailMeShortlist' requires 'userConsented' to be true: only send it after the person asked for the email");

    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.emailShortlist({
        email: String(args.email),
        stayIds: args.stayIds.map((n: unknown) => Number(n)).filter((n: number) => Number.isFinite(n)),
        userConsented: true,
      });
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('emailMeShortlist failed', err, true);
    }
  }

  if (request.params.name === "getStaysByWiFiSpeed") {
      const minWiFiDownloadSpeed = Number(request.params.arguments?.minWiFiDownloadSpeed) || 10;
      const limit = Number(request.params.arguments?.limit) || 15;
      const connStrRaw = process.env.NOMADSTAYS_DB_CONNECTION ?? '';
      let connStr = String(connStrRaw).trim().replace(/^=+\s*/, '');
      connStr = connStr.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').replace(/;(\d+);/, ',$1;');
      if (!connStr) {
        throw new Error("Environment variable NOMADSTAYS_DB_CONNECTION must be set to query the database");
      }
      try {
        const { getStaysByWiFiSpeed } = await import('./db/getStaysByWiFiSpeed.js');
        const stays = await getStaysByWiFiSpeed(connStr, { minWiFiDownloadSpeed, limit });
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify(stays)
          }],
          structuredContent: { stays },
          _meta: stayResultsToolInvocationMeta
        };
      } catch (err: any) {
        throw toSafeToolError('DB query failed', err, false);
      }
    }
  if (request.params.name === "getStaysByWorkReadiness") {
      const { dbConnectionFromEnv, clampScore, allowedConfidences } = await import('./workReadiness.js');
      const args = request.params.arguments ?? {};
      const minScore = clampScore(args.minScore, 7);
      const limit = Math.min(Math.max(Number(args.limit) || 15, 1), 50);
      const minConfidence = ["Low", "Medium", "High"].includes(String(args.minConfidence)) ? String(args.minConfidence) : "Medium";
      const connStr = dbConnectionFromEnv();
      if (!connStr) {
        throw new Error("Environment variable NOMADSTAYS_DB_CONNECTION must be set to query the database");
      }
      try {
        const { getStaysByWorkReadiness } = await import('./db/getStaysByWorkReadiness.js');
        const stays = await getStaysByWorkReadiness(connStr, {
          minScore,
          confidences: allowedConfidences(minConfidence),
          country: args.country ? String(args.country) : undefined,
          city: args.city ? String(args.city) : undefined,
          limit,
        });
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify(stays)
          }],
          structuredContent: { stays },
          _meta: stayResultsToolInvocationMeta
        };
      } catch (err: any) {
        throw toSafeToolError('DB query failed', err, false);
      }
    }
  if (request.params.name === "searchCoworkingSpaces" || request.params.name === "getCoworkingSpace") {
      const { dbConnectionFromEnv } = await import('./workReadiness.js');
      const args = request.params.arguments ?? {};
      const connStr = dbConnectionFromEnv();
      if (!connStr) {
        throw new Error("Environment variable NOMADSTAYS_DB_CONNECTION must be set to query the database");
      }
      const optNum = (v: unknown) => (v === undefined || v === null || v === "" ? undefined : Number(v));
      try {
        const cw = await import('./db/coworkingSearch.js');
        const result = request.params.name === "getCoworkingSpace"
          ? await cw.getCoworkingSpace(connStr, {
              coworkingId: optNum(args.coworkingId),
              slug: args.slug ? String(args.slug) : undefined,
            })
          : await cw.searchCoworkingSpaces(connStr, {
              name: args.name ? String(args.name) : undefined,
              country: args.country ? String(args.country) : undefined,
              city: args.city ? String(args.city) : undefined,
              region: args.region ? String(args.region) : undefined,
              minWiFiDownloadSpeed: optNum(args.minWiFiDownloadSpeed),
              minWiFiUploadSpeed: optNum(args.minWiFiUploadSpeed),
              hasWiFiTest: args.hasWiFiTest === true,
              nearLat: optNum(args.nearLat),
              nearLon: optNum(args.nearLon),
              radiusKm: optNum(args.radiusKm),
              sortBy: ["distance", "wifi", "name"].includes(String(args.sortBy)) ? (String(args.sortBy) as "distance" | "wifi" | "name") : undefined,
              limit: optNum(args.limit),
            });
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result) }],
          structuredContent: result as unknown as Record<string, unknown>,
        };
      } catch (err: any) {
        throw toSafeToolError('DB query failed', err, false);
      }
    }
  if (request.params.name === "getNearestStaysToCoworking") {
      const { dbConnectionFromEnv } = await import('./workReadiness.js');
      const args = request.params.arguments ?? {};
      const connStr = dbConnectionFromEnv();
      if (!connStr) {
        throw new Error("Environment variable NOMADSTAYS_DB_CONNECTION must be set to query the database");
      }
      const optNum = (v: unknown) => (v === undefined || v === null || v === "" ? undefined : Number(v));
      const optStr = (v: unknown) => (v ? String(v) : undefined);
      let result;
      try {
        const nearest = await import('./db/nearestStaysToCoworking.js');
        result = await nearest.getNearestStaysToCoworking(connStr, {
          coworkingId: optNum(args.coworkingId),
          slug: optStr(args.slug),
          name: optStr(args.name),
          country: optStr(args.country),
          city: optStr(args.city),
          region: optStr(args.region),
          staysPerSpace: optNum(args.staysPerSpace),
          maxDistanceKm: optNum(args.maxDistanceKm),
          bookableOnly: args.bookableOnly === true,
          limit: optNum(args.limit),
        });
      } catch (err: any) {
        // Argument mistakes are the caller's to fix; everything else is a database failure.
        if (typeof err?.message === 'string' && err.message.startsWith("Give '")) throw err;
        throw toSafeToolError('DB query failed', err, false);
      }
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }
  if (request.params.name === "signupNomadStaysAccount") {
    const args = request.params.arguments ?? {};
    const required = ["firstName", "lastName", "email", "telephone", "password", "acceptGdpr"] as const;
    for (const field of required) {
      if (args[field] === undefined || args[field] === null || args[field] === "") {
        throw new Error(`Tool 'signupNomadStaysAccount' requires '${field}' argument`);
      }
    }

    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.signUp({
        firstName: String(args.firstName),
        lastName: String(args.lastName),
        email: String(args.email),
        telephone: String(args.telephone),
        password: String(args.password),
        acceptGdpr: Boolean(args.acceptGdpr),
      });
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('signupNomadStaysAccount failed', err, true);
    }
  }

  if (request.params.name === "getStaysByCountry") {
    // Validate required parameter
    const countrycode = request.params.arguments?.countrycode;
    if (!countrycode) {
      throw new Error("Tool 'getStaysByCountry' requires 'countrycode' argument (2-letter code or country name)");
    }
    
    const limit = Number(request.params.arguments?.limit) || 15;

    const connStrRaw = process.env.NOMADSTAYS_DB_CONNECTION ?? '';
    let connStr = String(connStrRaw).trim().replace(/^=+\s*/, '');
    // strip surrounding quotes and fix port syntax if user pasted incorrectly
    connStr = connStr.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').replace(/;(\d+);/, ',$1;');
    if (!connStr) {
      throw new Error("Environment variable NOMADSTAYS_DB_CONNECTION must be set to query the database");
    }

    try {
      const { getStaysByCountry } = await import('./db/getStaysByCountry.js');
      const stays = await getStaysByCountry(connStr, { country: String(countrycode), limit });

      // Return the stays as a text content item (JSON string) so the tool
      // response validates against the MCP tool result schema.
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify(stays)
        }],
        structuredContent: { stays },
        _meta: stayResultsToolInvocationMeta
      };
    } catch (err: any) {
      // Surface the DB error to the client for easier debugging
      throw toSafeToolError('DB query failed', err, false);
    }
  }

  if (request.params.name === "getStaysByContinent") {
    // Validate required parameter
    const continent = request.params.arguments?.continent;
    if (!continent) {
      throw new Error("Tool 'getStaysByContinent' requires 'continent' argument (e.g., 'Europe', 'Asia')");
    }
    
    const limit = Number(request.params.arguments?.limit) || 15;

    const connStrRaw = process.env.NOMADSTAYS_DB_CONNECTION ?? '';
    let connStr = String(connStrRaw).trim().replace(/^=+\s*/, '');
    // strip surrounding quotes and fix port syntax if user pasted incorrectly
    connStr = connStr.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').replace(/;(\d+);/, ',$1;');
    if (!connStr) {
      throw new Error("Environment variable NOMADSTAYS_DB_CONNECTION must be set to query the database");
    }

    try {
      const { getStaysByContinent } = await import('./db/getStaysByContinent.js');
      const stays = await getStaysByContinent(connStr, { continent: String(continent), limit });

      // Return the stays as a text content item (JSON string) so the tool
      // response validates against the MCP tool result schema.
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify(stays)
        }],
        structuredContent: { stays },
        _meta: stayResultsToolInvocationMeta
      };
    } catch (err: any) {
      // Surface the DB error to the client for easier debugging
      throw toSafeToolError('DB query failed', err, false);
    }
  }

  if (request.params.name === "getStaysByLocation") {
    // Validate required parameter
    const location = request.params.arguments?.location;
    if (!location) {
      throw new Error("Tool 'getStaysByLocation' requires 'location' argument (e.g., 'Paris', 'California', 'Beach')");
    }
    
    const limit = Number(request.params.arguments?.limit) || 15;

    const connStrRaw = process.env.NOMADSTAYS_DB_CONNECTION ?? '';
    let connStr = String(connStrRaw).trim().replace(/^=+\s*/, '');
    // strip surrounding quotes and fix port syntax if user pasted incorrectly
    connStr = connStr.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').replace(/;(\d+);/, ',$1;');
    if (!connStr) {
      throw new Error("Environment variable NOMADSTAYS_DB_CONNECTION must be set to query the database");
    }

    try {
      const { getStaysByLocation } = await import('./db/getStaysByLocation.js');
      const stays = await getStaysByLocation(connStr, { location: String(location), limit });

      // Return the stays as a text content item (JSON string) so the tool
      // response validates against the MCP tool result schema.
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify(stays)
        }],
        structuredContent: { stays },
        _meta: stayResultsToolInvocationMeta
      };
    } catch (err: any) {
      // Surface the DB error to the client for easier debugging
      throw toSafeToolError('DB query failed', err, false);
    }
  }

  if (request.params.name === "searchHelpCenter") {
    const query = String(request.params.arguments?.query ?? '').trim();
    const limit = Number(request.params.arguments?.limit) || 15;
    const url = new URL('https://help.nomadstays.com/wp-json/wp/v2/knowledgebase');
    url.searchParams.set('per_page', '100');
    url.searchParams.set('_fields', 'title,content,slug');
    if (query) {
      url.searchParams.set('search', query);
    }

    try {
      const response = await fetch(url.toString(), { headers: { 'Accept': 'application/json' } });
      if (!response.ok) {
        throw new Error(`Help center request failed with status ${response.status} ${response.statusText}`);
      }
      const articles = await response.json();
      const results = Array.isArray(articles) ? articles.slice(0, limit) : [];

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify(results)
        }]
      };
    } catch (err: any) {
      throw toSafeToolError('Help center query failed', err, true);
    }
  }

  if (request.params.name === "getHelpCenterArticle") {
    const id = String(request.params.arguments?.id ?? '').trim();
    if (!id) throw new Error("Tool 'getHelpCenterArticle' requires 'id' argument");

    // Numeric IDs use the direct endpoint; slugs use the ?slug= query param
    const isNumeric = /^\d+$/.test(id);
    const url = isNumeric
      ? `https://help.nomadstays.com/wp-json/wp/v2/knowledgebase/${encodeURIComponent(id)}?_fields=id,title,content,slug,excerpt,categories`
      : `https://help.nomadstays.com/wp-json/wp/v2/knowledgebase?slug=${encodeURIComponent(id)}&_fields=id,title,content,slug,excerpt,categories`;

    try {
      const response = await fetch(url, { headers: { 'Accept': 'application/json' } });
      if (!response.ok) {
        throw new Error(`Help center request failed with status ${response.status} ${response.statusText}`);
      }
      const data = await response.json();
      // Slug lookups return an array; unwrap to a single object if possible
      const article = Array.isArray(data) ? (data[0] ?? null) : data;
      if (!article) throw new Error(`No article found with slug: ${id}`);

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify(article)
        }]
      };
    } catch (err: any) {
      throw toSafeToolError('Help center article fetch failed', err, true);
    }
  }

  if (request.params.name === "listHelpCenterCategories") {
    const url = 'https://help.nomadstays.com/wp-json/wp/v2/knowledgebase_cat?per_page=100&_fields=id,name,slug,description,count';

    try {
      const response = await fetch(url, { headers: { 'Accept': 'application/json' } });
      if (!response.ok) {
        throw new Error(`Help center request failed with status ${response.status} ${response.statusText}`);
      }
      const categories = await response.json();

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify(Array.isArray(categories) ? categories : [])
        }]
      };
    } catch (err: any) {
      throw toSafeToolError('Help center categories fetch failed', err, true);
    }
  }

  if (request.params.name === "getStaysByLifestyle") {
    // Validate required parameter
    const lifestyle = request.params.arguments?.lifestyle;
    if (!lifestyle) {
      throw new Error("Tool 'getStaysByLifestyle' requires 'lifestyle' argument (e.g., 'Digital Nomad', 'Beach', 'City')");
    }
    
    const limit = Number(request.params.arguments?.limit) || 15;

    const connStrRaw = process.env.NOMADSTAYS_DB_CONNECTION ?? '';
    let connStr = String(connStrRaw).trim().replace(/^=+\s*/, '');
    // strip surrounding quotes and fix port syntax if user pasted incorrectly
    connStr = connStr.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').replace(/;(\d+);/, ',$1;');
    if (!connStr) {
      throw new Error("Environment variable NOMADSTAYS_DB_CONNECTION must be set to query the database");
    }

    try {
      const { getStaysByLifestyle } = await import('./db/getStaysByLifestyle.js');
      const stays = await getStaysByLifestyle(connStr, { lifestyle: String(lifestyle), limit });

      // Return the stays as a text content item (JSON string) so the tool
      // response validates against the MCP tool result schema.
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify(stays)
        }],
        structuredContent: { stays },
        _meta: stayResultsToolInvocationMeta
      };
    } catch (err: any) {
      // Surface the DB error to the client for easier debugging
      throw toSafeToolError('DB query failed', err, false);
    }
  }



  if (request.params.name === "getStayByID") {
    const id = request.params.arguments?.id ?? null;
    if (!id) throw new Error("Tool 'getStayByID' requires 'id' argument");

    const connStrRaw = process.env.NOMADSTAYS_DB_CONNECTION ?? '';
    let connStr = String(connStrRaw).trim().replace(/^=+\s*/, '');
    // strip surrounding quotes and fix port syntax if user pasted incorrectly
    connStr = connStr.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').replace(/;(\d+);/, ',$1;');
    if (!connStr) {
      throw new Error("Environment variable NOMADSTAYS_DB_CONNECTION must be set to query the database");
    }

    try {
      const { getStayByID } = await import('./db/getStayByID.js');
      const stay = await getStayByID(connStr, String(id));

      // Return the stay as a text content item (JSON string) so the tool
      // response validates against the MCP tool result schema.
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify(stay)
        }]
      };
    } catch (err: any) {
      // Surface the DB error to the client for easier debugging
      throw toSafeToolError('DB query failed', err, false);
    }
  }

  if (request.params.name === "getAllLifestyles") {
    const connStrRaw = process.env.NOMADSTAYS_DB_CONNECTION ?? '';
    let connStr = String(connStrRaw).trim().replace(/^=+\s*/, '');
    // strip surrounding quotes and fix port syntax if user pasted incorrectly
    connStr = connStr.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').replace(/;(\d+);/, ',$1;');
    if (!connStr) {
      throw new Error("Environment variable NOMADSTAYS_DB_CONNECTION must be set to query the database");
    }

    try {
      const { getAllLifestyles } = await import('./db/getAllLifestyles.js');
      const lifestyles = await getAllLifestyles(connStr);

      // Return the lifestyles as a text content item (JSON string) so the tool
      // response validates against the MCP tool result schema.
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify(lifestyles)
        }]
      };
    } catch (err: any) {
      // Surface the DB error to the client for easier debugging in dev
      throw toSafeToolError('DB query failed', err, false);
    }
  }

  if (request.params.name === "getStayCountsByCountry") {
    const connStrRaw = process.env.NOMADSTAYS_DB_CONNECTION ?? '';
    let connStr = String(connStrRaw).trim().replace(/^=+\s*/, '');
    // strip surrounding quotes and fix port syntax if user pasted incorrectly
    connStr = connStr.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').replace(/;(\d+);/, ',$1;');
    if (!connStr) {
      throw new Error("Environment variable NOMADSTAYS_DB_CONNECTION must be set to query the database");
    }

    try {
      const { getStayCountsByCountry } = await import('./db/getStayCountsByCountry.js');
      const continent = request.params.arguments?.continent;
      const counts = await getStayCountsByCountry(connStr, { continent: continent ? String(continent) : null });

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify(counts)
        }]
      };
    } catch (err: any) {
      throw toSafeToolError('DB query failed', err, false);
    }
  }

  if (request.params.name === "checkStayAvailability") {
    const stayId = request.params.arguments?.stayId ?? null;
    const checkIn = request.params.arguments?.checkIn ?? null;
    const checkOut = request.params.arguments?.checkOut ?? null;
    const roomType = request.params.arguments?.roomType ?? null;

    if (!stayId) throw new Error("Tool 'checkStayAvailability' requires 'stayId' argument");
    if (!checkIn) throw new Error("Tool 'checkStayAvailability' requires 'checkIn' argument");
    if (!checkOut) throw new Error("Tool 'checkStayAvailability' requires 'checkOut' argument");

    const connStrRaw = process.env.NOMADSTAYS_DB_CONNECTION ?? '';
    let connStr = String(connStrRaw).trim().replace(/^=+\s*/, '');
    connStr = connStr.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').replace(/;(\d+);/, ',$1;');
    if (!connStr) {
      throw new Error("Environment variable NOMADSTAYS_DB_CONNECTION must be set to query the database");
    }

    try {
      const { checkStayAvailability } = await import('./db/checkStayAvailability.js');
      const result = await checkStayAvailability(connStr, {
        stayId: String(stayId),
        checkIn: String(checkIn),
        checkOut: String(checkOut),
        roomType: roomType ? String(roomType) : undefined
      });

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify(result)
        }],
        structuredContent: result,
        _meta: availabilityToolInvocationMeta
      };
    } catch (err: any) {
      throw toSafeToolError('DB query failed', err, false);
    }
  }

  if (request.params.name === "hasAvailabilityInWindow") {
    const stayId = request.params.arguments?.stayId ?? null;
    const fromDate = request.params.arguments?.fromDate ?? null;
    const windowDays = Number(request.params.arguments?.windowDays) || 180;
    const minLengthOfStay = Number(request.params.arguments?.minLengthOfStay) || null;

    if (!stayId) throw new Error("Tool 'hasAvailabilityInWindow' requires 'stayId' argument");
    if (!fromDate) throw new Error("Tool 'hasAvailabilityInWindow' requires 'fromDate' argument");
    if (!minLengthOfStay) throw new Error("Tool 'hasAvailabilityInWindow' requires 'minLengthOfStay' argument");

    const connStrRaw = process.env.NOMADSTAYS_DB_CONNECTION ?? '';
    let connStr = String(connStrRaw).trim().replace(/^=+\s*/, '');
    connStr = connStr.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').replace(/;(\d+);/, ',$1;');
    if (!connStr) {
      throw new Error("Environment variable NOMADSTAYS_DB_CONNECTION must be set to query the database");
    }

    try {
      const { hasAvailabilityInWindow } = await import('./db/hasAvailabilityInWindow.js');
      const result = await hasAvailabilityInWindow(connStr, {
        stayId: String(stayId),
        fromDate: String(fromDate),
        windowDays,
        minLengthOfStay
      });

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify(result)
        }],
        structuredContent: result,
        _meta: availabilityToolInvocationMeta
      };
    } catch (err: any) {
      throw toSafeToolError('DB query failed', err, false);
    }
  }

  if (request.params.name === "findNearestAvailability") {
    const stayId = request.params.arguments?.stayId ?? null;
    const preferredCheckIn = request.params.arguments?.preferredCheckIn ?? null;
    const minLengthOfStay = Number(request.params.arguments?.minLengthOfStay) || null;
    const maxLengthOfStay = request.params.arguments?.maxLengthOfStay ? Number(request.params.arguments.maxLengthOfStay) : undefined;
    const searchWindowDays = request.params.arguments?.searchWindowDays ? Number(request.params.arguments.searchWindowDays) : undefined;

    if (!stayId) throw new Error("Tool 'findNearestAvailability' requires 'stayId' argument");
    if (!preferredCheckIn) throw new Error("Tool 'findNearestAvailability' requires 'preferredCheckIn' argument");
    if (!minLengthOfStay) throw new Error("Tool 'findNearestAvailability' requires 'minLengthOfStay' argument");

    const connStrRaw = process.env.NOMADSTAYS_DB_CONNECTION ?? '';
    let connStr = String(connStrRaw).trim().replace(/^=+\s*/, '');
    connStr = connStr.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').replace(/;(\d+);/, ',$1;');
    if (!connStr) {
      throw new Error("Environment variable NOMADSTAYS_DB_CONNECTION must be set to query the database");
    }

    try {
      const { findNearestAvailability } = await import('./db/findNearestAvailability.js');
      const result = await findNearestAvailability(connStr, { 
        stayId: String(stayId), 
        preferredCheckIn: String(preferredCheckIn), 
        minLengthOfStay, 
        maxLengthOfStay, 
        searchWindowDays 
      });

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify(result)
        }]
      };
    } catch (err: any) {
      throw toSafeToolError('DB query failed', err, false);
    }
  }

  if (request.params.name === "getAvailabilityByMonth") {
    const stayId = request.params.arguments?.stayId ?? null;
    const year = Number(request.params.arguments?.year) || null;
    const month = Number(request.params.arguments?.month) || null;
    const minLengthOfStay = Number(request.params.arguments?.minLengthOfStay) || null;

    if (!stayId) throw new Error("Tool 'getAvailabilityByMonth' requires 'stayId' argument");
    if (!year) throw new Error("Tool 'getAvailabilityByMonth' requires 'year' argument");
    if (!month) throw new Error("Tool 'getAvailabilityByMonth' requires 'month' argument");
    if (!minLengthOfStay) throw new Error("Tool 'getAvailabilityByMonth' requires 'minLengthOfStay' argument");

    const connStrRaw = process.env.NOMADSTAYS_DB_CONNECTION ?? '';
    let connStr = String(connStrRaw).trim().replace(/^=+\s*/, '');
    connStr = connStr.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').replace(/;(\d+);/, ',$1;');
    if (!connStr) {
      throw new Error("Environment variable NOMADSTAYS_DB_CONNECTION must be set to query the database");
    }

    try {
      const { getAvailabilityByMonth } = await import('./db/getAvailabilityByMonth.js');
      const result = await getAvailabilityByMonth(connStr, { 
        stayId: String(stayId), 
        year, 
        month, 
        minLengthOfStay 
      });

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify(result)
        }]
      };
    } catch (err: any) {
      throw toSafeToolError('DB query failed', err, false);
    }
  }

  if (request.params.name === "getRoomAvailability") {
    const roomId = request.params.arguments?.roomId ?? null;
    const checkIn = request.params.arguments?.checkIn ?? null;
    const checkOut = request.params.arguments?.checkOut ?? null;

    if (!roomId && roomId !== 0) throw new Error("Tool 'getRoomAvailability' requires 'roomId' argument");
    if (!checkIn) throw new Error("Tool 'getRoomAvailability' requires 'checkIn' argument");
    if (!checkOut) throw new Error("Tool 'getRoomAvailability' requires 'checkOut' argument");

    const connStrRaw = process.env.NOMADSTAYS_DB_CONNECTION ?? '';
    let connStr = String(connStrRaw).trim().replace(/^=+\s*/, '');
    connStr = connStr.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').replace(/;(\d+);/, ',$1;');
    if (!connStr) {
      throw new Error("Environment variable NOMADSTAYS_DB_CONNECTION must be set to query the database");
    }

    try {
      const { getRoomAvailability } = await import('./db/getRoomAvailability.js');
      const result = await getRoomAvailability(connStr, { 
        roomId: String(roomId), 
        checkIn: String(checkIn), 
        checkOut: String(checkOut) 
      });

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify(result)
        }]
      };
    } catch (err: any) {
      throw toSafeToolError('DB query failed', err, false);
    }
  }

  if (request.params.name === "getStaysByBudget") {
    const countryCode = request.params.arguments?.countryCode ?? null;
    const continent = request.params.arguments?.continent ?? null;
    const durationDays = Number(request.params.arguments?.durationDays) || null;
    const maxPrice = Number(request.params.arguments?.maxPrice) || null;
    const currency = request.params.arguments?.currency ?? null;
    const checkInDate = request.params.arguments?.checkInDate ?? null;
    const limit = Number(request.params.arguments?.limit) || 15;

    if (!durationDays) throw new Error("Tool 'getStaysByBudget' requires 'durationDays' argument");
    if (!maxPrice) throw new Error("Tool 'getStaysByBudget' requires 'maxPrice' argument");
    if (!currency) throw new Error("Tool 'getStaysByBudget' requires 'currency' argument");

    const connStrRaw = process.env.NOMADSTAYS_DB_CONNECTION ?? '';
    let connStr = String(connStrRaw).trim().replace(/^=+\s*/, '');
    connStr = connStr.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').replace(/;(\d+);/, ',$1;');
    if (!connStr) {
      throw new Error("Environment variable NOMADSTAYS_DB_CONNECTION must be set to query the database");
    }

    try {
      const { getStaysByBudget } = await import('./db/getStaysByBudget.js');
      const stays = await getStaysByBudget(connStr, { 
        countryCode: countryCode ? String(countryCode) : null,
        continent: continent ? String(continent) : null,
        durationDays,
        maxPrice, 
        currency: String(currency), 
        checkInDate: checkInDate ? String(checkInDate) : null,
        limit 
      });

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify(stays)
        }],
        structuredContent: { stays },
        _meta: stayResultsToolInvocationMeta
      };
    } catch (err: any) {
      throw toSafeToolError('DB query failed', err, false);
    }
  }

  if (request.params.name === "getRoomAmenities") {
    const roomId = request.params.arguments?.roomId ?? null;

    if (!roomId && roomId !== 0) throw new Error("Tool 'getRoomAmenities' requires 'roomId' argument");

    const connStrRaw = process.env.NOMADSTAYS_DB_CONNECTION ?? '';
    let connStr = String(connStrRaw).trim().replace(/^=+\s*/, '');
    connStr = connStr.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').replace(/;(\d+);/, ',$1;');
    if (!connStr) {
      throw new Error("Environment variable NOMADSTAYS_DB_CONNECTION must be set to query the database");
    }

    try {
      const { getRoomAmenities } = await import('./db/getRoomAmenities.js');
      const result = await getRoomAmenities(connStr, String(roomId));

      return {
        content: [{
          type: "text" as const,
          text: result.text
        }]
      };
    } catch (err: any) {
      throw toSafeToolError('DB query failed', err, false);
    }
  }

  if (request.params.name === "getAllAmenities") {

    const connStrRaw = process.env.NOMADSTAYS_DB_CONNECTION ?? '';
    let connStr = String(connStrRaw).trim().replace(/^=+\s*/, '');
    connStr = connStr.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').replace(/;(\d+);/, ',$1;');
    if (!connStr) {
      throw new Error("Environment variable NOMADSTAYS_DB_CONNECTION must be set to query the database");
    }

    try {
      const { getAllAmenities } = await import('./db/getAllAmenities.js');
      const result = await getAllAmenities(connStr);

      return {
        content: [{
          type: "text" as const,
          text: result.text
        }]
      };
    } catch (err: any) {
      throw toSafeToolError('DB query failed', err, false);
    }
  }

  if (request.params.name === "getStaysByAmenities") {
    const amenities = request.params.arguments?.amenities ?? null;
    const matchType = String(request.params.arguments?.matchType ?? 'any');
    const minWifiSpeed = Number(request.params.arguments?.minWifiSpeed) || 0;
    const limit = Number(request.params.arguments?.limit) || 25;

    if (!amenities || !Array.isArray(amenities) || amenities.length === 0) {
      throw new Error("Tool 'getStaysByAmenities' requires 'amenities' argument (array of amenity names)");
    }
    if (!['any', 'all'].includes(matchType)) {
      throw new Error("Tool 'getStaysByAmenities' requires 'matchType' to be either 'any' or 'all'");
    }

    const connStrRaw = process.env.NOMADSTAYS_DB_CONNECTION ?? '';
    let connStr = String(connStrRaw).trim().replace(/^=+\s*/, '');
    connStr = connStr.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').replace(/;(\d+);/, ',$1;');
    if (!connStr) {
      throw new Error("Environment variable NOMADSTAYS_DB_CONNECTION must be set to query the database");
    }

    try {
      const { getStaysByAmenities } = await import('./db/getStaysByAmenities.js');
      const stays = await getStaysByAmenities(connStr, { 
        amenities: amenities as string[], 
        matchType: matchType as 'any' | 'all',
        minWifiSpeed,
        limit 
      });

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify(stays)
        }],
        structuredContent: { stays },
        _meta: stayResultsToolInvocationMeta
      };
    } catch (err: any) {
      throw toSafeToolError('DB query failed', err, false);
    }
  }

  // ── Owner-scoped lookup tools (require NOMADSTAYS_MCP_AGENT_TOKEN) ────────
  // Pair with the write tools below so an agent can show the host their current
  // values before changing anything, rather than guessing or blanking fields.

  if (request.params.name === "getMyStays") {
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.getMyStays();
      return {
        ...CompatibilityHelper.formatToolResponse(result),
        structuredContent: buildListCardsStructuredContent(result, {
          titleField: "title",
          booleanFields: ["listed"]
        }),
        _meta: listCardsToolInvocationMeta
      };
    } catch (err: any) {
      throw toSafeToolError('getMyStays failed', err, true);
    }
  }

  if (request.params.name === "getMyStayDetail") {
    const stayId = request.params.arguments?.stayId ?? null;
    if (!stayId) throw new Error("Tool 'getMyStayDetail' requires 'stayId' argument");

    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.getStayDetail(String(stayId));
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('getMyStayDetail failed', err, true);
    }
  }

  if (request.params.name === "getMyStayOnboardingStatus") {
    const stayId = request.params.arguments?.stayId ?? null;
    if (!stayId) throw new Error("Tool 'getMyStayOnboardingStatus' requires 'stayId' argument");

    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.getOnboardingStatus(String(stayId));
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('getMyStayOnboardingStatus failed', err, true);
    }
  }

  if (request.params.name === "getMyStayRooms") {
    const stayId = request.params.arguments?.stayId ?? null;
    if (!stayId) throw new Error("Tool 'getMyStayRooms' requires 'stayId' argument");

    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.getRooms(String(stayId));
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('getMyStayRooms failed', err, true);
    }
  }

  if (request.params.name === "getMyStayPackages") {
    const stayId = request.params.arguments?.stayId ?? null;
    if (!stayId) throw new Error("Tool 'getMyStayPackages' requires 'stayId' argument");

    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.getPackages(String(stayId));
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('getMyStayPackages failed', err, true);
    }
  }

  if (request.params.name === "getMyStayOrganisationalData") {
    const stayId = request.params.arguments?.stayId ?? null;
    if (!stayId) throw new Error("Tool 'getMyStayOrganisationalData' requires 'stayId' argument");

    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.getStayOrganisational(String(stayId));
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('getMyStayOrganisationalData failed', err, true);
    }
  }

  if (request.params.name === "getMyBusinessProfile") {
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.getBusinessProfile();
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('getMyBusinessProfile failed', err, true);
    }
  }

  // ── Write tools (require NOMADSTAYS_MCP_AGENT_TOKEN) ──────────────────────

  if (request.params.name === "updateStayDetail") {
    const stayId = request.params.arguments?.stayId ?? null;
    if (!stayId) throw new Error("Tool 'updateStayDetail' requires 'stayId' argument");

    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    const { title, description } = request.params.arguments ?? {};
    try {
      await mcpAgentClient.patchStayDetail(String(stayId), { title, description });
      return CompatibilityHelper.formatToolResponse({ updated: true, stayId });
    } catch (err: any) {
      throw toSafeToolError('updateStayDetail failed', err, true);
    }
  }

  if (request.params.name === "createStayRoom") {
    const stayId = request.params.arguments?.stayId ?? null;
    if (!stayId) throw new Error("Tool 'createStayRoom' requires 'stayId' argument");
    const { roomTitle } = request.params.arguments ?? {};
    if (!roomTitle) throw new Error("Tool 'createStayRoom' requires 'roomTitle' argument");

    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    const { stayId: _s, ...body } = request.params.arguments as Record<string, unknown>;
    try {
      const result = await mcpAgentClient.createRoom(String(stayId), body);
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('createStayRoom failed', err, true);
    }
  }

  if (request.params.name === "updateStayRoom") {
    const stayId = request.params.arguments?.stayId ?? null;
    const roomId = request.params.arguments?.roomId ?? null;
    if (!stayId) throw new Error("Tool 'updateStayRoom' requires 'stayId' argument");
    if (!roomId) throw new Error("Tool 'updateStayRoom' requires 'roomId' argument");

    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    const { stayId: _s, roomId: _r, ...body } = request.params.arguments as Record<string, unknown>;
    try {
      await mcpAgentClient.patchRoom(String(stayId), String(roomId), body);
      return CompatibilityHelper.formatToolResponse({ updated: true, stayId, roomId });
    } catch (err: any) {
      throw toSafeToolError('updateStayRoom failed', err, true);
    }
  }

  if (request.params.name === "getStaySupplierConnection") {
    const stayId = request.params.arguments?.stayId ?? null;
    if (!stayId) throw new Error("Tool 'getStaySupplierConnection' requires 'stayId' argument");
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.getSupplierConnection(String(stayId));
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('getStaySupplierConnection failed', err, true);
    }
  }

  if (request.params.name === "updateStaySupplierConnection") {
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    const stayId = args.stayId ?? null;
    if (!stayId) throw new Error("Tool 'updateStaySupplierConnection' requires 'stayId' argument");
    const body: Record<string, unknown> = {};
    if (args.mcpServerUrl !== undefined) body.mcpServerUrl = String(args.mcpServerUrl ?? "");
    if (args.mcpApiKey !== undefined) body.mcpApiKey = String(args.mcpApiKey ?? "");
    if (args.pricesByDay !== undefined) body.pricesByDay = args.pricesByDay === true;
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      await mcpAgentClient.patchSupplierConnection(String(stayId), body);
      return CompatibilityHelper.formatToolResponse({ updated: true, stayId, fields: Object.keys(body) });
    } catch (err: any) {
      throw toSafeToolError('updateStaySupplierConnection failed', err, true);
    }
  }

  if (request.params.name === "listMyStayBookings") {
    const stayId = request.params.arguments?.stayId ?? null;
    if (!stayId) throw new Error("Tool 'listMyStayBookings' requires 'stayId' argument");
    const from = request.params.arguments?.from;
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.listStayBookings(String(stayId), from ? String(from) : undefined);
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('listMyStayBookings failed', err, true);
    }
  }

  if (request.params.name === "confirmStayBooking") {
    const args = request.params.arguments ?? {};
    const pnr = args.pnr ?? null;
    if (!pnr) throw new Error("Tool 'confirmStayBooking' requires 'pnr' argument");
    if (typeof args.confirmed !== "boolean") throw new Error("Tool 'confirmStayBooking' requires 'confirmed' (true or false)");
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.confirmStayBooking(String(pnr), {
        confirmed: args.confirmed,
        supplierReference: args.supplierReference != null ? String(args.supplierReference) : undefined,
        reason: args.reason != null ? String(args.reason) : undefined,
      });
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('confirmStayBooking failed', err, true);
    }
  }

  if (request.params.name === "deleteStayRoom") {
    const stayId = request.params.arguments?.stayId ?? null;
    const roomId = request.params.arguments?.roomId ?? null;
    if (!stayId) throw new Error("Tool 'deleteStayRoom' requires 'stayId' argument");
    if (!roomId) throw new Error("Tool 'deleteStayRoom' requires 'roomId' argument");
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      await mcpAgentClient.deleteRoom(String(stayId), String(roomId));
      return CompatibilityHelper.formatToolResponse({ deleted: true, stayId, roomId });
    } catch (err: any) {
      throw toSafeToolError('deleteStayRoom failed', err, true);
    }
  }

  if (request.params.name === "getRoomTypeOptions") {
    const stayId = request.params.arguments?.stayId ?? null;
    if (!stayId) throw new Error("Tool 'getRoomTypeOptions' requires 'stayId' argument (valid room types depend on whether the Stay is boutique or standard, and — for standard Stays — which types are already in use)");
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.getRoomTypesForStay(String(stayId));
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('getRoomTypeOptions failed', err, true);
    }
  }

  if (request.params.name === "getRoomFacilityOptions") {
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.getRoomFacilities();
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('getRoomFacilityOptions failed', err, true);
    }
  }

  if (request.params.name === "deleteRoomPhoto") {
    const stayId = request.params.arguments?.stayId ?? null;
    const roomId = request.params.arguments?.roomId ?? null;
    const roomArea = request.params.arguments?.roomArea ?? null;
    const fileName = request.params.arguments?.fileName ?? null;
    if (!stayId) throw new Error("Tool 'deleteRoomPhoto' requires 'stayId' argument");
    if (!roomId) throw new Error("Tool 'deleteRoomPhoto' requires 'roomId' argument");
    if (!roomArea) throw new Error("Tool 'deleteRoomPhoto' requires 'roomArea' argument ('photos' or 'workspace')");
    if (!fileName) throw new Error("Tool 'deleteRoomPhoto' requires 'fileName' argument (call getMyStayRooms to find it)");
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      await mcpAgentClient.deleteRoomPhoto(String(stayId), String(roomId), String(roomArea), String(fileName));
      return CompatibilityHelper.formatToolResponse({ deleted: true, stayId, roomId, roomArea, fileName });
    } catch (err: any) {
      throw toSafeToolError('deleteRoomPhoto failed', err, true);
    }
  }

  if (request.params.name === "reorderRoomPhotos") {
    const stayId = request.params.arguments?.stayId ?? null;
    const roomId = request.params.arguments?.roomId ?? null;
    const roomArea = request.params.arguments?.roomArea ?? null;
    const fileNames = request.params.arguments?.fileNames ?? null;
    if (!stayId) throw new Error("Tool 'reorderRoomPhotos' requires 'stayId' argument");
    if (!roomId) throw new Error("Tool 'reorderRoomPhotos' requires 'roomId' argument");
    if (!roomArea) throw new Error("Tool 'reorderRoomPhotos' requires 'roomArea' argument ('photos' or 'workspace')");
    if (!Array.isArray(fileNames)) {
      throw new Error("Tool 'reorderRoomPhotos' requires 'fileNames' as an array — the full room gallery in the desired order (call getMyStayRooms first)");
    }
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      await mcpAgentClient.reorderRoomPhotos(String(stayId), String(roomId), String(roomArea), { fileNames });
      return CompatibilityHelper.formatToolResponse({ reordered: true, stayId, roomId, roomArea });
    } catch (err: any) {
      throw toSafeToolError('reorderRoomPhotos failed', err, true);
    }
  }

  if (request.params.name === "createStayPackage") {
    const stayId = request.params.arguments?.stayId ?? null;
    if (!stayId) throw new Error("Tool 'createStayPackage' requires 'stayId' argument");
    const { packageName } = request.params.arguments ?? {};
    if (!packageName) throw new Error("Tool 'createStayPackage' requires 'packageName' argument");

    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    const { stayId: _s, ...body } = request.params.arguments as Record<string, unknown>;
    try {
      const result = await mcpAgentClient.createPackage(String(stayId), body);
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('createStayPackage failed', err, true);
    }
  }

  if (request.params.name === "updateStayPackage") {
    const stayId = request.params.arguments?.stayId ?? null;
    const packageId = request.params.arguments?.packageId ?? null;
    if (!stayId) throw new Error("Tool 'updateStayPackage' requires 'stayId' argument");
    if (!packageId) throw new Error("Tool 'updateStayPackage' requires 'packageId' argument");

    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    const { stayId: _s, packageId: _p, ...body } = request.params.arguments as Record<string, unknown>;
    try {
      await mcpAgentClient.patchPackage(String(stayId), String(packageId), body);
      return CompatibilityHelper.formatToolResponse({ updated: true, stayId, packageId });
    } catch (err: any) {
      throw toSafeToolError('updateStayPackage failed', err, true);
    }
  }

  if (request.params.name === "deleteStayPackage") {
    const stayId = request.params.arguments?.stayId ?? null;
    const packageId = request.params.arguments?.packageId ?? null;
    if (!stayId) throw new Error("Tool 'deleteStayPackage' requires 'stayId' argument");
    if (!packageId) throw new Error("Tool 'deleteStayPackage' requires 'packageId' argument");
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      await mcpAgentClient.deletePackage(String(stayId), String(packageId));
      return CompatibilityHelper.formatToolResponse({ deleted: true, stayId, packageId });
    } catch (err: any) {
      throw toSafeToolError('deleteStayPackage failed', err, true);
    }
  }

  if (request.params.name === "getCurrencyOptions") {
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.getCurrencies();
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('getCurrencyOptions failed', err, true);
    }
  }

  if (request.params.name === "updateStayOrganisationalData") {
    const stayId = request.params.arguments?.stayId ?? null;
    if (!stayId) throw new Error("Tool 'updateStayOrganisationalData' requires 'stayId' argument");

    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    const { stayId: _s, ...body } = request.params.arguments as Record<string, unknown>;
    try {
      await mcpAgentClient.patchStayOrganisational(String(stayId), body);
      return CompatibilityHelper.formatToolResponse({ updated: true, stayId });
    } catch (err: any) {
      throw toSafeToolError('updateStayOrganisationalData failed', err, true);
    }
  }

  if (request.params.name === "updateHostBusinessProfile") {
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    const body = request.params.arguments as Record<string, unknown>;
    try {
      await mcpAgentClient.patchBusinessProfile(body);
      return CompatibilityHelper.formatToolResponse({ updated: true });
    } catch (err: any) {
      throw toSafeToolError('updateHostBusinessProfile failed', err, true);
    }
  }

  if (request.params.name === "uploadStayPhoto") {
    const stayId = request.params.arguments?.stayId ?? null;
    const area = request.params.arguments?.area ?? null;
    const url = request.params.arguments?.url ?? null;
    const base64 = request.params.arguments?.base64 ?? null;
    if (!stayId) throw new Error("Tool 'uploadStayPhoto' requires 'stayId' argument");
    if (!area) throw new Error("Tool 'uploadStayPhoto' requires 'area' argument (listing, main, workspace, host, or room)");
    if (!url && !base64) throw new Error("Tool 'uploadStayPhoto' requires either 'url' or 'base64'");
    if (url && base64) throw new Error("Tool 'uploadStayPhoto' accepts only one of 'url' or 'base64', not both");
    if (area === 'room' && !request.params.arguments?.roomId) {
      throw new Error("Tool 'uploadStayPhoto' requires 'roomId' when area is 'room' (call getMyStayRooms to find it)");
    }

    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    const { stayId: _s, ...body } = request.params.arguments as Record<string, unknown>;
    try {
      const result = await mcpAgentClient.uploadPhoto(String(stayId), body);
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('uploadStayPhoto failed', err, true);
    }
  }

  if (request.params.name === "getMyStayContacts") {
    const stayId = request.params.arguments?.stayId ?? null;
    if (!stayId) throw new Error("Tool 'getMyStayContacts' requires 'stayId' argument");
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.getStayContacts(String(stayId));
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('getMyStayContacts failed', err, true);
    }
  }

  if (request.params.name === "updateStayContacts") {
    const stayId = request.params.arguments?.stayId ?? null;
    if (!stayId) throw new Error("Tool 'updateStayContacts' requires 'stayId' argument");
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    const { stayId: _s, ...body } = request.params.arguments as Record<string, unknown>;
    try {
      await mcpAgentClient.patchStayContacts(String(stayId), body);
      return CompatibilityHelper.formatToolResponse({ updated: true, stayId });
    } catch (err: any) {
      throw toSafeToolError('updateStayContacts failed', err, true);
    }
  }

  if (request.params.name === "getMyStayFacilities") {
    const stayId = request.params.arguments?.stayId ?? null;
    const group = request.params.arguments?.group ?? null;
    if (!stayId) throw new Error("Tool 'getMyStayFacilities' requires 'stayId' argument");
    if (!group) throw new Error("Tool 'getMyStayFacilities' requires 'group' argument (call getFacilityGroups to see valid group names)");
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.getStayFacilities(String(stayId), String(group));
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('getMyStayFacilities failed', err, true);
    }
  }

  if (request.params.name === "updateStayFacilities") {
    const stayId = request.params.arguments?.stayId ?? null;
    const group = request.params.arguments?.group ?? null;
    const facilityDetailIds = request.params.arguments?.facilityDetailIds ?? null;
    if (!stayId) throw new Error("Tool 'updateStayFacilities' requires 'stayId' argument");
    if (!group) throw new Error("Tool 'updateStayFacilities' requires 'group' argument");
    if (!Array.isArray(facilityDetailIds)) {
      throw new Error("Tool 'updateStayFacilities' requires 'facilityDetailIds' as an array (the FULL replacement list of selected IDs — call getMyStayFacilities first to see current selections and valid IDs)");
    }
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      await mcpAgentClient.patchStayFacilities(String(stayId), String(group), { facilityDetailIds });
      return CompatibilityHelper.formatToolResponse({ updated: true, stayId, group });
    } catch (err: any) {
      throw toSafeToolError('updateStayFacilities failed', err, true);
    }
  }

  if (request.params.name === "getFacilityGroups") {
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.getFacilityGroups();
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('getFacilityGroups failed', err, true);
    }
  }

  if (request.params.name === "getStayTypeOptions") {
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.getStayTypes();
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('getStayTypeOptions failed', err, true);
    }
  }

  if (request.params.name === "getCountryOptions") {
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.getCountries();
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('getCountryOptions failed', err, true);
    }
  }

  if (request.params.name === "getCancellationPolicyOptions") {
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.getCancellationPolicies();
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('getCancellationPolicyOptions failed', err, true);
    }
  }

  if (request.params.name === "getAdditionalInformationOptions") {
    const filterName = request.params.arguments?.filterName ?? null;
    if (!filterName) throw new Error("Tool 'getAdditionalInformationOptions' requires 'filterName' (one of: Children Allowed, Pets Allowed, Parking)");
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.getAdditionalInformationOptions(String(filterName));
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('getAdditionalInformationOptions failed', err, true);
    }
  }

  if (request.params.name === "getBusinessModelOptions") {
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.getBusinessModels();
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('getBusinessModelOptions failed', err, true);
    }
  }

  if (request.params.name === "getMyStayPhotos") {
    const stayId = request.params.arguments?.stayId ?? null;
    if (!stayId) throw new Error("Tool 'getMyStayPhotos' requires 'stayId' argument");
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.getStayPhotos(String(stayId));
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('getMyStayPhotos failed', err, true);
    }
  }

  if (request.params.name === "deleteStayPhoto") {
    const stayId = request.params.arguments?.stayId ?? null;
    const area = request.params.arguments?.area ?? null;
    const fileName = request.params.arguments?.fileName ?? null;
    if (!stayId) throw new Error("Tool 'deleteStayPhoto' requires 'stayId' argument");
    if (!area) throw new Error("Tool 'deleteStayPhoto' requires 'area' argument (listing, main, workspace, or host)");
    if (!fileName) throw new Error("Tool 'deleteStayPhoto' requires 'fileName' argument (call getMyStayPhotos to find it)");
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      await mcpAgentClient.deleteStayPhoto(String(stayId), String(area), String(fileName));
      return CompatibilityHelper.formatToolResponse({ deleted: true, stayId, area, fileName });
    } catch (err: any) {
      throw toSafeToolError('deleteStayPhoto failed', err, true);
    }
  }

  if (request.params.name === "reorderStayPhotos") {
    const stayId = request.params.arguments?.stayId ?? null;
    const area = request.params.arguments?.area ?? null;
    const fileNames = request.params.arguments?.fileNames ?? null;
    if (!stayId) throw new Error("Tool 'reorderStayPhotos' requires 'stayId' argument");
    if (!area) throw new Error("Tool 'reorderStayPhotos' requires 'area' argument ('listing' or 'workspace')");
    if (!Array.isArray(fileNames)) {
      throw new Error("Tool 'reorderStayPhotos' requires 'fileNames' as an array — the full gallery in the desired order (call getMyStayPhotos first to see current filenames)");
    }
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      await mcpAgentClient.reorderStayPhotos(String(stayId), String(area), { fileNames });
      return CompatibilityHelper.formatToolResponse({ reordered: true, stayId, area });
    } catch (err: any) {
      throw toSafeToolError('reorderStayPhotos failed', err, true);
    }
  }

  if (request.params.name === "getProductInfo") {
    const productId = request.params.arguments?.productId ?? null;
    if (productId == null) throw new Error("Tool 'getProductInfo' requires 'productId' argument");
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.getProductInfo(String(productId));
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('getProductInfo failed', err, true);
    }
  }

  if (request.params.name === "purchaseProduct") {
    const productId = request.params.arguments?.productId ?? null;
    const applicationId = request.params.arguments?.applicationId ?? undefined;
    if (productId == null) throw new Error("Tool 'purchaseProduct' requires 'productId' argument");
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.purchaseProduct(String(productId), applicationId != null ? String(applicationId) : undefined);
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('purchaseProduct failed', err, true);
    }
  }

  if (request.params.name === "getPurchaseStatus") {
    const saleId = request.params.arguments?.saleId ?? null;
    if (!saleId) throw new Error("Tool 'getPurchaseStatus' requires 'saleId' argument");
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.getPurchaseStatus(String(saleId));
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('getPurchaseStatus failed', err, true);
    }
  }

  if (request.params.name === "listStayApplications") {
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.listStayApplications();
      return {
        ...CompatibilityHelper.formatToolResponse(result),
        structuredContent: buildListCardsStructuredContent(result, {
          titleField: "stayName",
          booleanFields: ["submitted", "accepted"]
        }),
        _meta: listCardsToolInvocationMeta
      };
    } catch (err: any) {
      throw toSafeToolError('listStayApplications failed', err, true);
    }
  }

  if (request.params.name === "getStayApplication") {
    const applicationId = request.params.arguments?.applicationId ?? null;
    if (applicationId == null) throw new Error("Tool 'getStayApplication' requires 'applicationId' argument");
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.getStayApplication(String(applicationId));
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('getStayApplication failed', err, true);
    }
  }

  if (request.params.name === "createStayApplication") {
    const { applicationId, ...body } = request.params.arguments ?? {};
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.createStayApplication(body);
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('createStayApplication failed', err, true);
    }
  }

  if (request.params.name === "saveStayApplication") {
    const { applicationId, ...body } = request.params.arguments ?? {};
    if (applicationId == null) throw new Error("Tool 'saveStayApplication' requires 'applicationId' argument");
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.saveStayApplication(String(applicationId), body);
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('saveStayApplication failed', err, true);
    }
  }

  if (request.params.name === "submitStayApplication") {
    const applicationId = request.params.arguments?.applicationId ?? null;
    if (applicationId == null) throw new Error("Tool 'submitStayApplication' requires 'applicationId' argument");
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.submitStayApplication(String(applicationId));
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('submitStayApplication failed', err, true);
    }
  }

  if (request.params.name === "listExperienceApplications") {
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.listExperienceApplications();
      return {
        ...CompatibilityHelper.formatToolResponse(result),
        structuredContent: buildListCardsStructuredContent(result, {
          titleField: "experienceName",
          booleanFields: ["submitted", "accepted"]
        }),
        _meta: listCardsToolInvocationMeta
      };
    } catch (err: any) {
      throw toSafeToolError('listExperienceApplications failed', err, true);
    }
  }

  if (request.params.name === "getExperienceApplication") {
    const applicationId = request.params.arguments?.applicationId ?? null;
    if (applicationId == null) throw new Error("Tool 'getExperienceApplication' requires 'applicationId' argument");
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.getExperienceApplication(String(applicationId));
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('getExperienceApplication failed', err, true);
    }
  }

  if (request.params.name === "createExperienceApplication") {
    const { applicationId, ...body } = request.params.arguments ?? {};
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.createExperienceApplication(body);
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('createExperienceApplication failed', err, true);
    }
  }

  if (request.params.name === "saveExperienceApplication") {
    const { applicationId, ...body } = request.params.arguments ?? {};
    if (applicationId == null) throw new Error("Tool 'saveExperienceApplication' requires 'applicationId' argument");
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.saveExperienceApplication(String(applicationId), body);
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('saveExperienceApplication failed', err, true);
    }
  }

  if (request.params.name === "submitExperienceApplication") {
    const applicationId = request.params.arguments?.applicationId ?? null;
    if (applicationId == null) throw new Error("Tool 'submitExperienceApplication' requires 'applicationId' argument");
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.submitExperienceApplication(String(applicationId));
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('submitExperienceApplication failed', err, true);
    }
  }

  if (request.params.name === "quoteStayBooking") {
    const packageId = request.params.arguments?.packageId ?? null;
    const checkIn = request.params.arguments?.checkIn ?? null;
    const checkOut = request.params.arguments?.checkOut ?? null;
    if (packageId == null) throw new Error("Tool 'quoteStayBooking' requires 'packageId' argument");
    if (!checkIn) throw new Error("Tool 'quoteStayBooking' requires 'checkIn' argument");
    if (!checkOut) throw new Error("Tool 'quoteStayBooking' requires 'checkOut' argument");
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.quoteStayBooking({
        packageId: String(packageId),
        checkIn: String(checkIn),
        checkOut: String(checkOut),
        rooms: request.params.arguments?.rooms != null ? Number(request.params.arguments.rooms) : undefined,
        adults: request.params.arguments?.adults != null ? Number(request.params.arguments.adults) : undefined,
        children: request.params.arguments?.children != null ? Number(request.params.arguments.children) : undefined,
        pets: request.params.arguments?.pets != null ? Number(request.params.arguments.pets) : undefined,
      });
      return {
        ...CompatibilityHelper.formatToolResponse(result),
        structuredContent: result,
        _meta: bookingToolInvocationMeta
      };
    } catch (err: any) {
      throw toSafeToolError('quoteStayBooking failed', err, true);
    }
  }

  if (request.params.name === "bookStay") {
    const quoteId = request.params.arguments?.quoteId ?? null;
    if (!quoteId) throw new Error("Tool 'bookStay' requires 'quoteId' argument");
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.bookStay({
        quoteId: String(quoteId),
        contactName: request.params.arguments?.contactName != null ? String(request.params.arguments.contactName) : undefined,
        contactEmail: request.params.arguments?.contactEmail != null ? String(request.params.arguments.contactEmail) : undefined,
        contactPhone: request.params.arguments?.contactPhone != null ? String(request.params.arguments.contactPhone) : undefined,
        specialRequest: request.params.arguments?.specialRequest != null ? String(request.params.arguments.specialRequest) : undefined,
      });
      return {
        ...CompatibilityHelper.formatToolResponse(result),
        structuredContent: result,
        _meta: bookingToolInvocationMeta
      };
    } catch (err: any) {
      throw toSafeToolError('bookStay failed', err, true);
    }
  }

  if (request.params.name === "createStayEnquiry") {
    const args = request.params.arguments ?? {};
    const stayId = Number(args.stayId);
    const message = args.message != null ? String(args.message) : "";
    if (!Number.isInteger(stayId) || stayId <= 0) throw new Error("Tool 'createStayEnquiry' requires a numeric 'stayId'");
    if (!message.trim()) throw new Error("Tool 'createStayEnquiry' requires a 'message'");
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.createStayEnquiry({
        stayId,
        message,
        arrivalDate: args.arrivalDate != null ? String(args.arrivalDate) : undefined,
        nights: args.nights != null ? Number(args.nights) : undefined,
      });
      return {
        ...CompatibilityHelper.formatToolResponse(result),
        structuredContent: result
      };
    } catch (err: any) {
      throw toSafeToolError('createStayEnquiry failed', err, true);
    }
  }

  if (request.params.name === "getBookingStatus") {
    const pnr = request.params.arguments?.pnr ?? null;
    if (!pnr) throw new Error("Tool 'getBookingStatus' requires 'pnr' argument");
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.getBookingStatus(String(pnr));
      return {
        ...CompatibilityHelper.formatToolResponse(result),
        structuredContent: result,
        _meta: bookingToolInvocationMeta
      };
    } catch (err: any) {
      throw toSafeToolError('getBookingStatus failed', err, true);
    }
  }

  if (request.params.name === "getCancellationOptions") {
    const pnr = request.params.arguments?.pnr ?? null;
    if (!pnr) throw new Error("Tool 'getCancellationOptions' requires 'pnr' argument");
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.getCancellationOptions(String(pnr));
      return {
        ...CompatibilityHelper.formatToolResponse(result),
        structuredContent: result
      };
    } catch (err: any) {
      throw toSafeToolError('getCancellationOptions failed', err, true);
    }
  }

  if (request.params.name === "cancelBooking") {
    const args = request.params.arguments ?? {};
    const pnr = args.pnr ?? null;
    if (!pnr) throw new Error("Tool 'cancelBooking' requires 'pnr' argument");
    if (args.confirm !== true) {
      throw new Error("Tool 'cancelBooking' requires confirm: true. Call getCancellationOptions, show the member what cancelling means, and only call cancelBooking once they have explicitly agreed.");
    }
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.cancelBooking(String(pnr), {
        confirm: true,
        reason: args.reason != null ? String(args.reason) : undefined,
      });
      return {
        ...CompatibilityHelper.formatToolResponse(result),
        structuredContent: result
      };
    } catch (err: any) {
      throw toSafeToolError('cancelBooking failed', err, true);
    }
  }

  if (request.params.name === "listMyBookings") {
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.listMyBookings();
      return {
        ...CompatibilityHelper.formatToolResponse(result),
        structuredContent: buildListCardsStructuredContent(result, {
          titleField: "stayTitle",
          statusField: "status",
          actionUrlField: "checkoutUrl",
          actionLabel: "Complete payment"
        }),
        _meta: listCardsToolInvocationMeta
      };
    } catch (err: any) {
      throw toSafeToolError('listMyBookings failed', err, true);
    }
  }

  if (request.params.name === "listCoworkingApplications") {
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.listCoworkingApplications();
      return {
        ...CompatibilityHelper.formatToolResponse(result),
        structuredContent: buildListCardsStructuredContent(result, {
          titleField: "coworkingName",
          booleanFields: ["submitted", "accepted"]
        }),
        _meta: listCardsToolInvocationMeta
      };
    } catch (err: any) {
      throw toSafeToolError('listCoworkingApplications failed', err, true);
    }
  }

  if (request.params.name === "getCoworkingApplication") {
    const applicationId = request.params.arguments?.applicationId ?? null;
    if (applicationId == null) throw new Error("Tool 'getCoworkingApplication' requires 'applicationId' argument");
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.getCoworkingApplication(String(applicationId));
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('getCoworkingApplication failed', err, true);
    }
  }

  if (request.params.name === "createCoworkingApplication") {
    const { applicationId, ...body } = request.params.arguments ?? {};
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.createCoworkingApplication(body);
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('createCoworkingApplication failed', err, true);
    }
  }

  if (request.params.name === "saveCoworkingApplication") {
    const { applicationId, ...body } = request.params.arguments ?? {};
    if (applicationId == null) throw new Error("Tool 'saveCoworkingApplication' requires 'applicationId' argument");
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.saveCoworkingApplication(String(applicationId), body);
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('saveCoworkingApplication failed', err, true);
    }
  }

  if (request.params.name === "submitCoworkingApplication") {
    const applicationId = request.params.arguments?.applicationId ?? null;
    if (applicationId == null) throw new Error("Tool 'submitCoworkingApplication' requires 'applicationId' argument");
    const { mcpAgentClient } = await import('./db/mcpAgentClient.js');
    try {
      const result = await mcpAgentClient.submitCoworkingApplication(String(applicationId));
      return CompatibilityHelper.formatToolResponse(result);
    } catch (err: any) {
      throw toSafeToolError('submitCoworkingApplication failed', err, true);
    }
  }

  // WANTED, both sides (nomad = 'bookings' scope, Stay Partner = 'listings' scope): src/wanted/wantedTools.ts.
  if (WANTED_TOOL_NAMES.has(request.params.name)) {
    try {
      const result = await runWantedTool(request.params.name, (request.params.arguments ?? {}) as Record<string, unknown>);
      return {
        ...CompatibilityHelper.formatToolResponse(result),
        structuredContent: asStructured(result)
      };
    } catch (err: any) {
      throw new Error(`${request.params.name} failed: ${err?.message ?? String(err)}`);
    }
  }

  throw new Error("Unknown tool");
};

// Append the "free account = 5% saving" note to price-carrying tool results (see clientBenefit.ts).
server.setRequestHandler(CallToolRequestSchema, async (request) =>
  withClientBenefit(request.params.name, await withWorkReadiness(request.params.name, (await callToolHandler(request)) as any)));

/**
 * Handler for listing available stays as resources.
 */
server.setRequestHandler(ListResourcesRequestSchema, async () => {
  // Apps SDK widget templates — always listed, independent of DB connectivity
  const widgetResources = [
    {
      uri: STAY_RESULTS_TEMPLATE_URI,
      mimeType: "text/html+skybridge",
      name: "Stay results",
      description: "Stay results widget markup",
      _meta: stayResultsWidgetMeta,
    },
    {
      uri: AVAILABILITY_TEMPLATE_URI,
      mimeType: "text/html+skybridge",
      name: "Availability",
      description: "Stay availability widget markup",
      _meta: availabilityWidgetMeta,
    },
    {
      uri: BOOKING_TEMPLATE_URI,
      mimeType: "text/html+skybridge",
      name: "Booking",
      description: "Booking quote/checkout/status widget markup",
      _meta: bookingWidgetMeta,
    },
    {
      uri: LIST_CARDS_TEMPLATE_URI,
      mimeType: "text/html+skybridge",
      name: "List cards",
      description: "Generic list-of-records widget markup",
      _meta: listCardsWidgetMeta,
    },
    {
      uri: ONBOARDING_GUIDE_URI,
      mimeType: "text/markdown",
      name: "Onboarding a new Stay (guide for AI agents)",
      description: "Step-by-step briefing for a Stay Partner's AI agent: account, application, approval, building the listing, checking progress, and rules.",
    },
  ];

  // Try to include stays from DB if a connection is configured
  const connStrRaw = process.env.NOMADSTAYS_DB_CONNECTION ?? '';
  let connStr = String(connStrRaw).trim().replace(/^=+\s*/, '');
  // strip surrounding quotes and fix common port syntax mistakes
  connStr = connStr.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').replace(/;(\d+);/, ',$1;');
  if (!connStr) {
    return { resources: widgetResources };
  }

  try {
    const { getStaysByCountry } = await import('./db/getStaysByCountry.js');
    // Only log in HTTP mode to avoid interfering with stdio JSON-RPC protocol
    if (isHttpMode) {
      console.error('Listing stays via DB (masked): %s', connStr.replace(/Password=[^;]*/i, 'Password=***'));
    }
    const stays = await getStaysByCountry(connStr, { limit: 15 });

    const stayResources = stays.map(s => {
      const id = s.StayId ?? s.EntryId ?? null;
      if (!id) {
        if (isHttpMode) {
          console.warn('Skipping stay with missing id', s?.Title ?? '(no title)');
        }
        return null;
      }

      return {
        uri: `stay:///${id}`,
        mimeType: "application/json",
        name: String(s.Title ?? `Stay ${id}`),
        stayId: s.StayId ?? s.EntryId ?? null,
        description: String(s.Description ?? `${s.City ?? ''}${s.GeoLat != null && s.GeoLng != null ? ` (lat: ${s.GeoLat}, lon: ${s.GeoLng})` : ''}`),
        image: s.OgImage ?? null,
        address: s.Address ? { streetAddress: s.Address, addressLocality: s.City ?? '', addressRegion: s.State ?? '', postalCode: s.PostCode ?? '', addressCountry: s.CountryCode2Alpha ?? '' } : null,
        geo: (s.GeoLat != null && s.GeoLng != null) ? { '@type': 'GeoCoordinates', latitude: Number(s.GeoLat), longitude: Number(s.GeoLng) } : null,
        numberOfRooms: s.NumberOfRooms ?? null,
        priceRange: s.priceRange ?? null,
        priceCurrency: s.priceCurrency ?? null,
        amenityFeature: s.AmenityFeatures ?? null,
        petsAllowed: s.PetsAllowed ?? null
      };
    }).filter(Boolean);

    return { resources: [...widgetResources, ...stayResources] };
  } catch (err: any) {
    // If DB query fails, still surface the widget resources (don't hard-fail listing)
    console.error('Failed to list stays for resources:', err?.message ?? String(err));
    return { resources: widgetResources };
  }
});

/**
 * Handler for reading the contents of a specific stay.
 * Takes a stay:// URI and returns the stay content as JSON.
 */
server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  if (!request.params || !request.params.uri) throw new Error("ReadResource request missing 'uri' parameter");
  let url: URL;
  try {
    url = new URL(request.params.uri);
  } catch (err) {
    throw new Error(`Invalid resource URI: ${String(request.params.uri)}`);
  }

  // Apps SDK widget templates (ui://widget/...) — self-contained HTML, no DB lookup
  if (request.params.uri === STAY_RESULTS_TEMPLATE_URI) {
    return {
      contents: [{
        uri: STAY_RESULTS_TEMPLATE_URI,
        mimeType: "text/html+skybridge",
        text: stayResultsWidgetHtml,
        _meta: stayResultsWidgetMeta,
      }],
    };
  }

  if (request.params.uri === AVAILABILITY_TEMPLATE_URI) {
    return {
      contents: [{
        uri: AVAILABILITY_TEMPLATE_URI,
        mimeType: "text/html+skybridge",
        text: availabilityWidgetHtml,
        _meta: availabilityWidgetMeta,
      }],
    };
  }

  if (request.params.uri === BOOKING_TEMPLATE_URI) {
    return {
      contents: [{
        uri: BOOKING_TEMPLATE_URI,
        mimeType: "text/html+skybridge",
        text: bookingWidgetHtml,
        _meta: bookingWidgetMeta,
      }],
    };
  }

  if (request.params.uri === LIST_CARDS_TEMPLATE_URI) {
    return {
      contents: [{
        uri: LIST_CARDS_TEMPLATE_URI,
        mimeType: "text/html+skybridge",
        text: listCardsWidgetHtml,
        _meta: listCardsWidgetMeta,
      }],
    };
  }

  if (request.params.uri === ONBOARDING_GUIDE_URI) {
    return {
      contents: [{
        uri: ONBOARDING_GUIDE_URI,
        mimeType: "text/markdown",
        text: onboardingGuideMarkdown,
      }],
    };
  }

  const id = url.pathname.replace(/^\//, '');

  // Validate stay id early to avoid misleading "Stay undefined not found" errors
  if (url.protocol === 'stay:') {
    if (!id || id === 'undefined') throw new Error(`Invalid stay id: ${String(id)}`);

    const connStrRaw = process.env.NOMADSTAYS_DB_CONNECTION ?? '';
    let connStr = String(connStrRaw).trim().replace(/^=+\s*/, '');
    // strip surrounding quotes and fix common port syntax mistakes
    connStr = connStr.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').replace(/;(\d+);/, ',$1;');
    if (!connStr) throw new Error("Environment variable NOMADSTAYS_DB_CONNECTION must be set to read stays");

    try {
      const { getStayByID } = await import('./db/getStayByID.js');
      const stay = await getStayByID(connStr, id);
      if (!stay) throw new Error(`Stay ${id} not found`);

      const contents: any[] = [{
          uri: request.params.uri,
          mimeType: "application/json",
          text: JSON.stringify(stay),
          data: stay,
          summary: (stay as any).summary ?? { title: (stay as any).Title ?? null, city: (stay as any).City ?? null, lat: (stay as any).GeoLat ?? null, lon: (stay as any).GeoLng ?? null, priceRange: (stay as any).priceRange ?? null, url: (stay as any).URL ?? null, stayId: (stay as any).StayId ?? null }
        }];

      // If we built JSON-LD for this stay, include it as an additional content item
      if ((stay as any).jsonLd) {
        contents.push({
          uri: request.params.uri,
          mimeType: "application/ld+json",
          text: JSON.stringify((stay as any).jsonLd),
          data: (stay as any).jsonLd
        });
      }

      return { contents };
    } catch (err: any) {
      throw toSafeToolError('DB read failed', err, true);
    }
  }

  throw new Error(`Unknown resource type: ${url.protocol}`);
});

/**
 * Prompts: the Stay onboarding briefing (see guides/onboardNewStay.ts).
 */
server.setRequestHandler(ListPromptsRequestSchema, async () => ({
  prompts: [{
    name: ONBOARDING_PROMPT_NAME,
    title: "Onboard a new Stay",
    description: "Walks your AI agent through listing a new Stay on Nomad Stays: account, application and fee, approval, then building rooms, packages and photos until the listing is ready to go live.",
    arguments: [{
      name: "stayId",
      description: "OPTIONAL: the Stay's EntryID if it has already been approved and you only need to finish building the listing",
      required: false,
    }],
  }],
}));

server.setRequestHandler(GetPromptRequestSchema, async (request) => {
  if (request.params.name !== ONBOARDING_PROMPT_NAME) {
    throw new Error(`Unknown prompt: ${request.params.name}`);
  }
  const stayId = request.params.arguments?.stayId?.trim() || undefined;
  return {
    description: "Onboard a new Stay on Nomad Stays",
    messages: [{
      role: "user",
      content: { type: "text", text: buildOnboardingPromptText(stayId) },
    }],
  };
});

/**
 * Handler that lists available tools.
 */
server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      ...WANTED_TOOLS,
      {
        name: "getStayByID",
        description: "Returns full details for a single stay. The id parameter searches both EntryId and StayId fields. Each entry in Offers is a full price including taxes and charges for its lengthOfStay (7, 14 or 21 nights, or 1 calendar month). Where an offer has a priceComparison, it is a checked price for the same stay elsewhere (Airbnb's or Booking.com's total) with the date it was checked: quote it with its source and date when the person is comparing prices, and do not state a comparison for an offer that has none.",
        inputSchema: {
          type: "object",
          properties: {
            id: { type: "string", description: "Stay identifier (searches the EntryId field)" }
          },
          required: ["id"]
        },
        annotations: { title: "Get Stay Details", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },

      {
        name: "signupNomadStaysAccount",
        description: "Creates a new NomadStays account on behalf of a person who does not have one yet. No authentication required — this is how an AI agent gets a person started. The account is created but inactive until the person clicks the confirmation link sent to their email; this call returns no session or token, so the agent cannot sign in or act as the user itself. Once confirmed, the person can log in at nomadstays.com/Account/Login and request their own MCP bearer token or OAuth grant to let an agent manage their account/listings going forward.",
        inputSchema: {
          type: "object",
          properties: {
            firstName: { type: "string", description: "The person's first name" },
            lastName: { type: "string", description: "The person's last name" },
            email: { type: "string", description: "A real email address the person controls — the confirmation link is sent here and the account stays inactive until it's clicked" },
            telephone: { type: "string", description: "Contact telephone number" },
            password: { type: "string", description: "Account password, minimum 6 characters" },
            acceptGdpr: { type: "boolean", description: "Must be true, and only after showing the person this statement and getting their explicit agreement (the same wording as the website's sign-up form): \"I accept the Terms & Conditions (https://www.nomadstays.com/terms-and-conditions) and Privacy Policy (https://www.nomadstays.com/privacy), that the information collected is processed by Nomad Stays in order to receive the service, and I consent to analytics and advertising cookies as described in the Cookie Policy (https://www.nomadstays.com/cookies) and to receiving updates & newsletters.\" Never assume agreement on the person's behalf." }
          },
          required: ["firstName", "lastName", "email", "telephone", "password", "acceptGdpr"]
        },
        annotations: { title: "Sign Up for a Nomad Stays Account", readOnlyHint: false, destructiveHint: false, openWorldHint: false }
      },

      {
        name: "emailMeShortlist",
        description: "Emails the person a one-off shortlist of up to 5 stays they have been looking at, with member prices, and a link to create a free account. Members save around 5% - create an account today while it's free. Use it when the person has no account yet and would like to keep or come back to these stays, or says they'll decide later. ONLY call it after the person has asked for the email to be sent to them and given you their address; set userConsented to true to confirm that. It sends one email per address (repeat requests are ignored), never marketing, and carries an opt-out link. Prices and links are looked up by Nomad Stays, not taken from you. The reply is always the same whether or not an email is sent.",
        inputSchema: {
          type: "object",
          properties: {
            email: { type: "string", description: "The person's own email address, given to you by them for this purpose" },
            stayIds: { type: "array", items: { type: "number" }, minItems: 1, maxItems: 5, description: "Stay ids (EntryId from the stay search tools) for the stays to include, best match first. Maximum 5." },
            userConsented: { type: "boolean", description: "Set to true only if the person explicitly asked for this shortlist to be emailed to this address." }
          },
          required: ["email", "stayIds", "userConsented"]
        },
        annotations: { title: "Email Me This Shortlist", readOnlyHint: false, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "getStaysByCountry",
        description: "Returns stays from the NomadStays database. Search by 2-letter country code (e.g., 'MA', 'US') or country name (e.g., 'Antigua' matches 'Antigua and Barbuda')",
        inputSchema: {
          type: "object",
          properties: {
            countrycode: {
              type: "string",
              description: "2-letter country code (e.g., 'MA', 'US') or partial country name (e.g., 'Antigua')"
            },
            limit: {
              type: "number",
              description: "Maximum number of results to return (default: 15)"
            }
          },
          required: ["countrycode"]
        },
        _meta: stayResultsWidgetMeta,
        annotations: { title: "Search Stays by Country", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "getStaysByContinent",
        description: "Returns stays from the NomadStays database filtered by continent. Search by continent name (e.g., 'Europe', 'Asia', 'Africa', 'North America', 'South America', 'Oceania')",
        inputSchema: {
          type: "object",
          properties: {
            continent: {
              type: "string",
              description: "Continent name or partial match (e.g., 'Europe', 'Asia', 'Africa')"
            },
            limit: {
              type: "number",
              description: "Maximum number of results to return (default: 15)"
            }
          },
          required: ["continent"]
        },
        _meta: stayResultsWidgetMeta,
        annotations: { title: "Search Stays by Continent", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "getStaysByLocation",
        description: "Returns stays from the NomadStays database that match a location search term. Searches across City, State, location_name, location_country, and location_description fields. Use this for flexible location searches (e.g., 'Paris', 'California', 'Beach', 'Mountain')",
        inputSchema: {
          type: "object",
          properties: {
            location: {
              type: "string",
              description: "Location search term to match against City, State, location_name, location_country, or location_description (e.g., 'Paris', 'California', 'Beach', 'Mountain')"
            },
            limit: {
              type: "number",
              description: "Maximum number of results to return (default: 15)"
            }
          },
          required: ["location"]
        },
        _meta: stayResultsWidgetMeta,
        annotations: { title: "Search Stays by Location", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "searchHelpCenter",
        description: "Search NomadStays Help Center articles from the public knowledgebase endpoint and return matching title/content/slug entries.",
        inputSchema: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "Search term to match against Help Center knowledgebase articles"
            },
            limit: {
              type: "number",
              description: "Maximum number of results to return (default: 15)"
            }
          },
          required: []
        },
        annotations: { title: "Search Help Center", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "getHelpCenterArticle",
        description: "Fetch a specific NomadStays Help Center article by its ID. Returns the full article content, title, slug, and categories.",
        inputSchema: {
          type: "object",
          properties: {
            id: {
              type: "string",
              description: "The WordPress post ID of the Help Center article (e.g., '123')"
            }
          },
          required: ["id"]
        },
        annotations: { title: "Get Help Center Article", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "listHelpCenterCategories",
        description: "List all available NomadStays Help Center categories. Returns category ID, name, slug, description, and article count for each category.",
        inputSchema: {
          type: "object",
          properties: {},
          required: []
        },
        annotations: { title: "List Help Center Categories", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "getStaysByLifestyle",
        description: "Returns stays from the NomadStays database filtered by lifestyle/genre category (e.g., 'Digital Nomad', 'Beach Life', 'City Living', 'Mountain Retreat'). Each stay can belong to multiple lifestyle categories.",
        inputSchema: {
          type: "object",
          properties: {
            lifestyle: { 
              type: "string",
              description: "Lifestyle/genre category name or partial match (e.g., 'Digital Nomad', 'Beach', 'City'). Use getAllLifestyles tool to see all available categories."
            },
            limit: { 
              type: "number",
              description: "Maximum number of results to return (default: 15)"
            }
          },
          required: ["lifestyle"]
        },
        _meta: stayResultsWidgetMeta,
        annotations: { title: "Search Stays by Lifestyle", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },

      {
        name: "getStaysByBudget",
        description: "Search for stays that fit within a budget for a given duration. Country is OPTIONAL - can search globally or filter by specific country. Perfect for queries like 'Find me somewhere to stay for 1 month under EUR 1000' or 'Find me a place in Spain for 1 month under EUR 1000'.",
        inputSchema: {
          type: "object",
          properties: {
            countryCode: {
              type: "string",
              description: "OPTIONAL: 2-letter country code (e.g., 'ES', 'PT') or country name (e.g., 'Spain'). If omitted, searches all countries globally."
            },
            continent: {
              type: "string",
              description: "OPTIONAL: Continent name (e.g., 'Europe', 'Asia', 'Africa'). Filters results to stays in countries on this continent. If omitted, searches all continents globally."
            },
            durationDays: {
              type: "number",
              description: "Duration of stay in days (e.g., 30 for 1 month, 90 for 3 months)"
            },
            maxPrice: {
              type: "number",
              description: "Maximum price for the entire duration (e.g., 1000 for EUR 1000)"
            },
            currency: {
              type: "string",
              description: "Currency code (e.g., 'EUR', 'USD', 'GBP')"
            },
            checkInDate: {
              type: "string",
              description: "OPTIONAL: Check-in date. Can be a full date (e.g., '2026-05-15'), a month name (e.g., 'May' ? uses May 1st), or omit for today (2026-01-19)"
            },
            limit: {
              type: "number",
              description: "Maximum number of results to return (default: 15)"
            }
          },
          required: ["durationDays", "maxPrice", "currency"]
        },
        _meta: stayResultsWidgetMeta,
        annotations: { title: "Search Stays by Budget", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },

      {
        name: "getStaysByAmenities",
        description: "Find all stays that have specific amenities. Searches both stay-level amenities (referenced by tbStayFacilities) and room-level amenities (referenced by tbRoomFacilities). Use matchType 'any' to find stays with at least one amenity, or 'all' to find stays with all requested amenities. Can optionally filter by minimum WiFi download speed.",
        inputSchema: {
          type: "object",
          properties: {
            amenities: {
              type: "array",
              items: { type: "string" },
              description: "Array of amenity names to search for (e.g., ['WiFi', 'Air Conditioning', 'Pool']). Use getAllAmenities to see all available amenities."
            },
            matchType: {
              type: "string",
              enum: ["any", "all"],
              description: "OPTIONAL: 'any' (default) finds stays with at least one amenity, 'all' finds stays with all amenities"
            },
            minWifiSpeed: {
              type: "number",
              description: "OPTIONAL: Minimum WiFi download speed in Mbps (default: 0). Only returns stays with WiFi speed at or above this threshold."
            },
            limit: {
              type: "number",
              description: "Maximum number of results to return (default: 25)"
            }
          },
          required: ["amenities"]
        },
        _meta: stayResultsWidgetMeta,
        annotations: { title: "Search Stays by Amenities", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "getStaysByWiFiSpeed",
        description: "Find all stays with WiFi download speed greater than 10Mbps, listed and not suspended.",
        inputSchema: {
          type: "object",
          properties: {
            minWiFiDownloadSpeed: {
              type: "number",
              description: "Minimum WiFi download speed in Mbps (default: 10)"
            },
            limit: {
              type: "number",
              description: "Maximum number of results to return (default: 15)"
            }
          },
          required: []
        },
        _meta: stayResultsWidgetMeta,
        annotations: { title: "Find Stays with Fast Wi-Fi", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },

      {
        name: "getStaysByWorkReadiness",
        description: "Find Stays whose Work-Readiness Score (out of 10) is at or above a minimum, best first, bookable Stays ahead of enquiry-only ones. " +
          "The score shows how well a Stay is set up for remote work and is based on partner-declared details, AI-read photos and saved tests (Wi-Fi speed test, workspace, power, coworking nearby, backup). " +
          "Each result has a WorkReadiness object with the score, confidence (High, Medium or Low), the parts that make it up with their sources, and the parts not yet known. " +
          "Only Stays with enough evidence for a number are returned, so a Stay missing from the results has a lower score or not enough evidence yet. " +
          "When presenting scores, give the confidence and sources, say it is in Beta, and link the explanation: https://www.nomadstays.com/work-readiness-score . " +
          "Do not call the score verified or inspected.",
        inputSchema: {
          type: "object",
          properties: {
            minScore: { type: "number", description: "Minimum score out of 10 (default 7). 9 or more is strong evidence of fast Wi-Fi and a proper desk setup." },
            minConfidence: { type: "string", enum: ["Low", "Medium", "High"], description: "Minimum confidence (default Medium). High means four or more parts have evidence, including a saved speed test and a workspace seen in photos." },
            country: { type: "string", description: "Optional country name or 2-letter code, for example Portugal or PT" },
            city: { type: "string", description: "Optional city name, exact match" },
            limit: { type: "number", description: "Maximum results (default 15, max 50)" }
          },
          required: []
        },
        _meta: stayResultsWidgetMeta,
        annotations: { title: "Find Work-Ready Stays", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "searchCoworkingSpaces",
        description: "Search the Nomad Stays coworking directory (listed coworking spaces worldwide). Every filter is optional and filters combine: name, country, city, region (state/province), minimum Wi-Fi speed, and distance from a latitude/longitude. " +
          "Each result has name, street address, city, region, postcode, country, latitude, longitude, website, a nomadstays.com page URL and, where a speed test is saved, wifi (downloadMbps, uploadMbps, jitterMs, testedOn as YYYY-MM). distanceKm is added when searching near a point. " +
          "wifi is null when the listing has no speed figure; do not say such a space has slow or no Wi-Fi. " +
          "wifi.basis says what the figure is: 'saved speed test' (testedOn gives the month) or 'listing figure, no test date' (entered on the listing, NOT a measured test, so never call it a speed test). " +
          "Describe a tested figure as a speed test saved to the listing with its date, never as independent or verified by Nomad Stays. " +
          "Results with dataSource OpenStreetMap must be credited: " + COWORKING_OSM_ATTRIBUTION + ". " +
          "To find coworking near a place, geocode it yourself and pass nearLat and nearLon (default radius 25 km). To find Stays near a coworking space, use getStaysByLocation or getStaysByCountry with the same city. Anonymous, no account needed.",
        inputSchema: {
          type: "object",
          properties: {
            name: { type: "string", description: "Part of the space's name, for example 'Hub'" },
            country: { type: "string", description: "Exact country name (see getCountryOptions) or 2-letter code, for example Portugal or PT" },
            city: { type: "string", description: "City name; matches anywhere in the city field, for example 'Lisbon'" },
            region: { type: "string", description: "State, province or region; matches anywhere in the field, for example 'Bali' or 'Catalonia'" },
            minWiFiDownloadSpeed: { type: "number", description: "Only spaces with a saved download speed of at least this many Mbps" },
            minWiFiUploadSpeed: { type: "number", description: "Only spaces with a saved upload speed of at least this many Mbps" },
            hasWiFiTest: { type: "boolean", description: "Only spaces that have a saved Wi-Fi speed test" },
            nearLat: { type: "number", description: "Latitude (-90 to 90) of a point to search around. Needs nearLon." },
            nearLon: { type: "number", description: "Longitude (-180 to 180) of a point to search around. Needs nearLat." },
            radiusKm: { type: "number", description: "Search radius in km around nearLat/nearLon (default 25, max 500)" },
            sortBy: { type: "string", enum: ["distance", "wifi", "name"], description: "Default: distance when searching near a point, fastest Wi-Fi first when filtering by speed, otherwise name" },
            limit: { type: "number", description: "Maximum results (default 15, max 50)" }
          },
          required: []
        },
        annotations: { title: "Search Coworking Spaces", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "getCoworkingSpace",
        description: "Get one listed coworking space by coworkingId (from searchCoworkingSpaces) or by the slug in its nomadstays.com URL (https://www.nomadstays.com/coworking-space/<slug>). " +
          "Returns the same fields as searchCoworkingSpaces plus its description where one was written. Same Wi-Fi and OpenStreetMap rules as searchCoworkingSpaces. Anonymous, no account needed.",
        inputSchema: {
          type: "object",
          properties: {
            coworkingId: { type: "number", description: "The space's coworkingId" },
            slug: { type: "string", description: "The slug (or full page URL) from nomadstays.com/coworking-space/<slug>" }
          },
          required: []
        },
        annotations: { title: "Get a Coworking Space", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "getNearestStaysToCoworking",
        description: "For each coworking space, find the closest Nomad Stays (default the 2 nearest). Choose the spaces with coworkingId or slug (one space), or with name, country, city and/or region (the same filters as searchCoworkingSpaces; up to 25 spaces, default 10). " +
          "Each result has the coworking space (coworkingId, name, city, country, coordinates, dataSource, nomadStaysUrl) and nearestStays: stayId, title, city, country, url, coordinates, distanceKm (straight-line, not walking or driving time), bookable and bookingStatus. " +
          "Stays that can't be booked online have bookable false; offer createStayEnquiry for those, or set bookableOnly to true. Use getStayByID with a stayId for prices, rooms and availability, and checkStayAvailability before saying a Stay is bookable for dates. " +
          "Only Stays within maxDistanceKm (default 50, max 500) are returned, so a space can have fewer than the requested number or none. Spaces without coordinates are left out. " +
          "Results with dataSource OpenStreetMap must be credited: " + COWORKING_OSM_ATTRIBUTION + ". Anonymous, no account needed.",
        inputSchema: {
          type: "object",
          properties: {
            coworkingId: { type: "number", description: "One coworking space by its coworkingId (from searchCoworkingSpaces)" },
            slug: { type: "string", description: "One coworking space by the slug (or full page URL) from nomadstays.com/coworking-space/<slug>" },
            name: { type: "string", description: "Part of the coworking space's name" },
            country: { type: "string", description: "Exact country name (see getCountryOptions) or 2-letter code, for example Portugal or PT" },
            city: { type: "string", description: "City name; matches anywhere in the coworking space's city field" },
            region: { type: "string", description: "State, province or region of the coworking space" },
            staysPerSpace: { type: "number", description: "How many nearest Stays to return per coworking space (default 2, max 5)" },
            maxDistanceKm: { type: "number", description: "Ignore Stays farther than this many km from the space (default 50, max 500)" },
            bookableOnly: { type: "boolean", description: "Only Stays that can be booked online right now (default false: enquiry-only Stays are included and marked)" },
            limit: { type: "number", description: "When choosing spaces by name/country/city/region: how many spaces (default 10, max 25)" }
          },
          required: []
        },
        annotations: { title: "Nearest Stays to Coworking Spaces", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "getAllLifestyles",
        description: "Returns all active lifestyle/genre categories available in NomadStays. Use this to discover what lifestyle categories exist before searching with getStaysByLifestyle.",
        inputSchema: {
          type: "object",
          properties: {},
          required: []
        },
        annotations: { title: "List Lifestyle Categories", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },

      {
        name: "getStayCountsByCountry",
        description: "Returns how many stays NomadStays has in each country, most first. Each row has the country name, 2-letter code, continent, 'stays' (live public listings) and 'bookableNow' (those currently listed for booking). Use this for questions like 'which countries have the most stays', 'how many stays do you have in Spain' or 'where do you have stays'. Optionally filter by continent.",
        inputSchema: {
          type: "object",
          properties: {
            continent: {
              type: "string",
              description: "Optional continent name or partial match (e.g., 'Europe', 'Asia')"
            }
          },
          required: []
        },
        annotations: { title: "Count Stays by Country", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },

      {
        name: "getAllAmenities",
        description: "List all possible amenities in the database, grouped into Stay Amenities (referenced by tbStaysFacilities) and Room Amenities (referenced by tbStaysRoom.RoomFacilityFk).",
        inputSchema: {
          type: "object",
          properties: {},
          required: []
        },
        annotations: { title: "List All Amenities", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },

      {
        name: "checkStayAvailability",
        description: "Check if a specific stay is available for given check-in and check-out dates. Returns availability status and room details.",
        inputSchema: {
          type: "object",
          properties: {
            stayId: {
              type: "string",
              description: "The unique identifier of the stay"
            },
            checkIn: {
              type: "string",
              description: "Check-in date in ISO format (YYYY-MM-DD)"
            },
            checkOut: {
              type: "string",
              description: "Check-out date in ISO format (YYYY-MM-DD)"
            },
            roomType: {
              type: "string",
              description: "Optional specific room type to check availability for"
            }
          },
          required: ["stayId", "checkIn", "checkOut"]
        },
        _meta: availabilityWidgetMeta,
        annotations: { title: "Check Stay Availability", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },

      {
        name: "hasAvailabilityInWindow",
        description: "Efficiently checks whether a stay has ANY open booking window of a minimum length within a date range, without checking every single day. Use this to filter search results down to stays with real availability somewhere in the near future (e.g. 'available at all in the next 6 months for a month-long stay'), instead of calling checkStayAvailability repeatedly for individual dates.",
        inputSchema: {
          type: "object",
          properties: {
            stayId: {
              type: "string",
              description: "The unique identifier of the stay"
            },
            fromDate: {
              type: "string",
              description: "Start of the search window, ISO format (YYYY-MM-DD). Usually today's date."
            },
            windowDays: {
              type: "number",
              description: "How many days forward from fromDate to search (default: 180, i.e. 6 months)"
            },
            minLengthOfStay: {
              type: "number",
              description: "Minimum length of stay in days required (e.g. 30 for a month-long stay)"
            }
          },
          required: ["stayId", "fromDate", "minLengthOfStay"]
        },
        annotations: { title: "Check Availability in a Date Window", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },

      {
        name: "findNearestAvailability",
        description: "Find the nearest available dates when requested dates are not available. Searches for alternative check-in dates within a specified window and can adjust length of stay.",
        inputSchema: {
          type: "object",
          properties: {
            stayId: {
              type: "string",
              description: "The unique identifier of the stay"
            },
            preferredCheckIn: {
              type: "string",
              description: "Preferred check-in date in ISO format (YYYY-MM-DD)"
            },
            minLengthOfStay: {
              type: "number",
              description: "Minimum length of stay in days"
            },
            maxLengthOfStay: {
              type: "number",
              description: "Maximum length of stay in days (optional)"
            },
            searchWindowDays: {
              type: "number",
              description: "Number of days before and after preferred date to search (default: 90)"
            }
          },
          required: ["stayId", "preferredCheckIn", "minLengthOfStay"]
        },
        annotations: { title: "Find Nearest Available Dates", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },

      {
        name: "getAvailabilityByMonth",
        description: "Get all available booking windows in a specific month that meet the minimum length of stay requirement. Returns all possible check-in dates and their corresponding available periods.",
        inputSchema: {
          type: "object",
          properties: {
            stayId: {
              type: "string",
              description: "The unique identifier of the stay"
            },
            year: {
              type: "number",
              description: "Year (e.g., 2026)"
            },
            month: {
              type: "number",
              description: "Month number (1-12, where 1=January, 12=December)"
            },
            minLengthOfStay: {
              type: "number",
              description: "Minimum length of stay in days required"
            }
          },
          required: ["stayId", "year", "month", "minLengthOfStay"]
        },
        annotations: { title: "Get Availability by Month", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },

      {
        name: "getRoomAvailability",
        description: "Check a specific room's availability for each night in a date range. Returns availability status (available/not available) for each night.",
        inputSchema: {
          type: "object",
          properties: {
            roomId: {
              type: "string",
              description: "The unique identifier of the room (tbStaysRoom.EntryID)"
            },
            checkIn: {
              type: "string",
              description: "Check-in date in ISO format (YYYY-MM-DD)"
            },
            checkOut: {
              type: "string",
              description: "Check-out date in ISO format (YYYY-MM-DD)"
            }
          },
          required: ["roomId", "checkIn", "checkOut"]
        },
        annotations: { title: "Check Room Availability by Night", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },

      {
        name: "getRoomAmenities",
        description: "Get comprehensive list of all facilities and amenities for a specific room, including WiFi metrics (download/upload speed, jitter). Returns room details, all facilities, and network performance data.",
        inputSchema: {
          type: "object",
          properties: {
            roomId: {
              type: "string",
              description: "The unique identifier of the room (tbStaysRoom.EntryID)"
            }
          },
          required: ["roomId"]
        },
        annotations: { title: "Get Room Amenities and Wi-Fi Speeds", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },

      {
        name: "getMyStays",
        description: "List all Stays owned by the account bound to the MCP agent token. Returns stayId, title, listed and status for each — use this to find a stayId before calling any other owner-scoped tool. status is 'Live', 'Paused' or 'Closed'. Paused: the partner has hidden the Stay and it can't be booked, but it can still be edited and the partner can resume it. Closed: the partner has permanently taken the Stay off Nomad Stays, so it is read-only — every write tool for it fails with a 409 error and no further work should be done on it; tell the partner to contact Nomad Stays if it was closed by mistake. Partners pause or close a Stay themselves in their Stay dashboard (not through this connector). Requires NOMADSTAYS_MCP_AGENT_TOKEN. role is owner, or cohost where the owner has appointed this account to manage the Stay. A cohost can manage the listing, rooms, photos, facilities, packages and prices and can list its bookings; contacts, registration details, payment timing, a new Direct Booking Endpoint and the supplier connection are for the owner only.",
        inputSchema: {
          type: "object",
          properties: {},
          required: []
        },
        _meta: listCardsWidgetMeta,
        annotations: { title: "List My Stays", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "getMyStayDetail",
        description: "Get the current title, description, listed flag and status ('Live', 'Paused' or 'Closed') for one of your Stays. A Closed Stay is read-only and cannot be edited. Call this before updateStayDetail so the agent knows the current values and doesn't accidentally overwrite them. Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: {
          type: "object",
          properties: {
            stayId: { type: "number", description: "The Stay's EntryID (use getMyStays to find it)" }
          },
          required: ["stayId"]
        },
        annotations: { title: "Get My Stay Title and Description", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "getMyStayOnboardingStatus",
        description: "Get the Stay's listing-completion scores — the same six 'Listing Completion' cards shown on the Stay dashboard (Stay Details, Availability, Rooms, Packages, Wi-Fi, Operator Information), plus an overall completion percentage. Use this when a host asks how far along they are with onboarding or what's left to finish. Note: Wi-Fi is a test-freshness score (recency of the last speed test), not a speed rating. Operator Information is the same score the owner's dashboard shows, with a missingItems list of labels (e.g. 'Date of Birth', 'Banking Details') — those fields are owner-only and never writable via MCP, so relay the list to the owner. Stay Details is recalculated automatically after every MCP edit to details, organisational data, contacts, facilities or photos. Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: {
          type: "object",
          properties: {
            stayId: { type: "number", description: "The Stay's EntryID (use getMyStays to find it)" }
          },
          required: ["stayId"]
        },
        annotations: { title: "Get Listing Completion Status", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "getMyStayRooms",
        description: "List all rooms currently configured on one of your Stays, including bed setup, occupancy, facilities (resolved to names, not just IDs), and every room/workspace photo as a viewable CDN URL. Call this before createStayRoom, updateStayRoom, deleteStayRoom, deleteRoomPhoto, or reorderRoomPhotos so the agent can show current values or find the right roomId/fileName. Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: {
          type: "object",
          properties: {
            stayId: { type: "number", description: "The Stay's EntryID (use getMyStays to find it)" }
          },
          required: ["stayId"]
        },
        annotations: { title: "List My Stay's Rooms", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "getMyStayPackages",
        description: "List all pricing packages on one of your Stays, including their full price tiers (days, buy price, sell price, comparison price, listed status). Call this before createStayPackage or updateStayPackage — hosts often forget exactly what packages/pricing they've already set. Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: {
          type: "object",
          properties: {
            stayId: { type: "number", description: "The Stay's EntryID (use getMyStays to find it)" }
          },
          required: ["stayId"]
        },
        annotations: { title: "List My Stay's Pricing Packages", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "getMyStayOrganisationalData",
        description: "Get a Stay's organisational data: address, check-in/out policy, pets/children/parking, cancellation policy, tourism/land-registration numbers. Call this before updateStayOrganisationalData so the agent knows current values. Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: {
          type: "object",
          properties: {
            stayId: { type: "number", description: "The Stay's EntryID (use getMyStays to find it)" }
          },
          required: ["stayId"]
        },
        annotations: { title: "Get My Stay's Organisational Data", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "getMyBusinessProfile",
        description: "Get the host account's business profile: legal business name, VAT/business registration numbers, whether registered as a business entity. Does NOT include bank or tax-ID details — those are never exposed via MCP. Call this before updateHostBusinessProfile. Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: {
          type: "object",
          properties: {},
          required: []
        },
        annotations: { title: "Get My Business Profile", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },

      {
        name: "updateStayDetail",
        description: "Update a Stay's title and/or description. Requires an MCP agent token (NOMADSTAYS_MCP_AGENT_TOKEN) scoped to the owning account. Only fields supplied are changed. Fails with a 409 if the Stay is Closed (check status with getMyStays first); the same applies to every other tool that edits a Stay, its rooms, packages, photos, contacts, facilities or supplier connection.",
        inputSchema: {
          type: "object",
          properties: {
            stayId: { type: "number", description: "The Stay's EntryID" },
            title: { type: "string", description: "OPTIONAL: new title" },
            description: { type: "string", description: "OPTIONAL: new description" }
          },
          required: ["stayId"]
        },
        annotations: { title: "Update Stay Title and Description", readOnlyHint: false, destructiveHint: true, openWorldHint: false }
      },
      {
        name: "createStayRoom",
        description: "Create a new room on a Stay. Call getRoomTypeOptions(stayId) and getRoomFacilityOptions() first to find valid roomTypeFK/roomFacilityFk values. Boutique Stays are capped at 6 rooms total (one per Boutique1-6 slot) — creation is rejected once all 6 exist. Requires an MCP agent token scoped to the owning account.",
        inputSchema: {
          type: "object",
          properties: {
            stayId: { type: "number", description: "The Stay's EntryID" },
            roomTitle: { type: "string", description: "Room name/title" },
            roomDescription: { type: "string", description: "OPTIONAL: room description" },
            roomTypeFK: { type: "number", description: "REQUIRED for non-boutique Stays — a roomTypeId from getRoomTypeOptions(stayId). IGNORED for boutique Stays — the next available Boutique1-6 slot is auto-assigned server-side, matching the host UI (which has no room-type picker for boutique room creation)." },
            beds: { type: "number", description: "OPTIONAL: number of beds" },
            maxPerson: { type: "number", description: "OPTIONAL: max occupancy" },
            mainBedSize: { type: "string", enum: ["Single", "Double", "Twin", "Queen", "King", "Other"], description: "OPTIONAL: main bed size" },
            otherBedSize: { type: "string", enum: ["Single", "Double", "Twin", "Queen", "King", "Other", ""], description: "OPTIONAL: other bed size, or empty for none" },
            roomFacilityFk: {
              type: "array",
              items: { type: "number" },
              description: "OPTIONAL: facilityDetailId values from getRoomFacilityOptions() — the full set of amenities this room has. Wi-Fi is added automatically even if omitted."
            },
            mcpRoomId: { type: "string", description: "OPTIONAL: external MCP room identifier to bind. NOT AVAILABLE for boutique Stays — the host UI has no field for this there, and the API will reject it." }
          },
          required: ["stayId", "roomTitle"]
        },
        annotations: { title: "Add a Room to a Stay", readOnlyHint: false, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "updateStayRoom",
        description: "Update an existing room on a Stay. Only fields supplied are changed. Call getRoomTypeOptions(stayId) and getRoomFacilityOptions() first to find valid roomTypeFK/roomFacilityFk values. Requires an MCP agent token scoped to the owning account.",
        inputSchema: {
          type: "object",
          properties: {
            stayId: { type: "number", description: "The Stay's EntryID" },
            roomId: { type: "number", description: "The room's EntryID (tbStaysRoom) — use getMyStayRooms to find it" },
            roomTitle: { type: "string" },
            roomDescription: { type: "string" },
            roomTypeFK: { type: "number", description: "A roomTypeId from getRoomTypeOptions(stayId)." },
            beds: { type: "number" },
            maxPerson: { type: "number" },
            mainBedSize: { type: "string", enum: ["Single", "Double", "Twin", "Queen", "King", "Other"] },
            otherBedSize: { type: "string", enum: ["Single", "Double", "Twin", "Queen", "King", "Other", ""] },
            roomFacilityFk: {
              type: "array",
              items: { type: "number" },
              description: "The FULL replacement list of facilityDetailId values from getRoomFacilityOptions() — anything not included will be removed (except Wi-Fi, which is always kept)."
            },
            mcpRoomId: { type: "string", description: "External MCP room identifier. NOT AVAILABLE for boutique Stays — the host UI has no field for this there, and the API will reject it." }
          },
          required: ["stayId", "roomId"]
        },
        annotations: { title: "Update a Room", readOnlyHint: false, destructiveHint: true, openWorldHint: false }
      },
      {
        name: "getStaySupplierConnection",
        description: "For Stay Partners whose own system holds availability and bookings (a connected supplier): show a Stay's connection to the partner's MCP server — the server URL, whether an API key is set (never the key itself), whether the Stay is priced by the day, the last sync time and error, and each room's mcpRoomId. Nomad Stays calls the partner's get_allocation, check_availability, create_booking and cancel_booking tools. Requires an MCP agent token scoped to the owning account. Stay owner only: not available to a cohost.",
        inputSchema: {
          type: "object",
          properties: {
            stayId: { type: "number", description: "The Stay's EntryID" }
          },
          required: ["stayId"]
        },
        annotations: { title: "Get Supplier Connection", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "updateStaySupplierConnection",
        description: "Connect a Stay to the partner's own MCP server, change the connection, or disconnect it (empty mcpServerUrl). The server must implement get_allocation, check_availability, create_booking and cancel_booking (Nomad Stays connected supplier spec) and be public https. Set each room's mcpRoomId with updateStayRoom. Only fields supplied are changed. Requires an MCP agent token scoped to the owning account. Stay owner only: not available to a cohost.",
        inputSchema: {
          type: "object",
          properties: {
            stayId: { type: "number", description: "The Stay's EntryID" },
            mcpServerUrl: { type: "string", description: "https URL of the partner's MCP server; empty string disconnects" },
            mcpApiKey: { type: "string", description: "Bearer token Nomad Stays sends to the partner's MCP server; empty string clears it. Never returned" },
            pricesByDay: { type: "boolean", description: "True if the partner prices by the day: its 1-month package price is for 31 nights, and a month booking is charged that price ÷ 31 for each actual night" }
          },
          required: ["stayId"]
        },
        annotations: { title: "Update Supplier Connection", readOnlyHint: false, destructiveHint: true, openWorldHint: false }
      },
      {
        name: "listMyStayBookings",
        description: "List the bookings on one of your Stays (from 30 days ago by default), with dates, rooms, guests, your price and the supplier status (pending_push, pending, confirmed, refused, cancelled…) and your supplier reference, so your system can reconcile with Nomad Stays. Never shows the booking fee the client paid Nomad Stays. Requires an MCP agent token scoped to the owning account.",
        inputSchema: {
          type: "object",
          properties: {
            stayId: { type: "number", description: "The Stay's EntryID" },
            from: { type: "string", description: "Only bookings checking out on or after this date (yyyy-MM-dd). Default: 30 days ago" }
          },
          required: ["stayId"]
        },
        annotations: { title: "List Bookings on My Stay", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "confirmStayBooking",
        description: "As a connected supplier, confirm a booking on one of your Stays that your system accepted as pending (confirmed: true with your supplierReference), or refuse it (confirmed: false with a reason). Confirm within 30 minutes of the booking or the Nomad Stays team is alerted. A refusal is a refused booking under the Stay Partner terms: the room is taken off sale automatically and the client must be relocated to an equal or better room. Requires an MCP agent token scoped to the owning account. Stay owner only: not available to a cohost.",
        inputSchema: {
          type: "object",
          properties: {
            pnr: { type: "string", description: "The Nomad Stays booking reference (booking_reference in create_booking)" },
            confirmed: { type: "boolean", description: "true to confirm, false to refuse" },
            supplierReference: { type: "string", description: "Your booking reference (required when confirming)" },
            reason: { type: "string", description: "Why the booking is refused (required when refusing)" }
          },
          required: ["pnr", "confirmed"]
        },
        annotations: { title: "Confirm or Refuse a Booking", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }
      },
      {
        name: "deleteStayRoom",
        description: "Delete (soft-delete) a room from a Stay. Requires an MCP agent token scoped to the owning account.",
        inputSchema: {
          type: "object",
          properties: {
            stayId: { type: "number", description: "The Stay's EntryID" },
            roomId: { type: "number", description: "The room's EntryID — use getMyStayRooms to find it" }
          },
          required: ["stayId", "roomId"]
        },
        annotations: { title: "Delete a Room", readOnlyHint: false, destructiveHint: true, openWorldHint: false }
      },
      {
        name: "getRoomTypeOptions",
        description: "List valid room types for a specific Stay's rooms (roomTypeFK in createStayRoom/updateStayRoom). Valid values depend on the Stay: boutique Stays choose from a fixed boutique type range; standard Stays are restricted to types already used on one of their own rooms. Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: {
          type: "object",
          properties: {
            stayId: { type: "number", description: "The Stay's EntryID" }
          },
          required: ["stayId"]
        },
        annotations: { title: "List Room Type Options", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "getRoomFacilityOptions",
        description: "List every room-level amenity/facility option available (roomFacilityFk in createStayRoom/updateStayRoom) — e.g. Wi-Fi, Air Conditioning, Private Bathroom. Wi-Fi is mandatory and always included even if not explicitly selected. Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: { type: "object", properties: {}, required: [] },
        annotations: { title: "List Room Facility Options", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "deleteRoomPhoto",
        description: "Delete one photo from a room's gallery. Call getMyStayRooms first to find the exact fileName. Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: {
          type: "object",
          properties: {
            stayId: { type: "number", description: "The Stay's EntryID" },
            roomId: { type: "number", description: "The room's EntryID" },
            roomArea: { type: "string", enum: ["photos", "workspace"], description: "'photos' for the regular room gallery, 'workspace' for the room's coworking gallery" },
            fileName: { type: "string", description: "The exact file name from getMyStayRooms" }
          },
          required: ["stayId", "roomId", "roomArea", "fileName"]
        },
        annotations: { title: "Delete a Room Photo", readOnlyHint: false, destructiveHint: true, openWorldHint: false }
      },
      {
        name: "reorderRoomPhotos",
        description: "Change the display order of a room's photo gallery. fileNames must be the FULL current gallery (same set, just reordered) — call getMyStayRooms first. Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: {
          type: "object",
          properties: {
            stayId: { type: "number", description: "The Stay's EntryID" },
            roomId: { type: "number", description: "The room's EntryID" },
            roomArea: { type: "string", enum: ["photos", "workspace"], description: "'photos' for the regular room gallery, 'workspace' for the room's coworking gallery" },
            fileNames: {
              type: "array",
              items: { type: "string" },
              description: "The complete gallery file names in the new desired order — must match the current set exactly (call getMyStayRooms first)"
            }
          },
          required: ["stayId", "roomId", "roomArea", "fileNames"]
        },
        annotations: { title: "Reorder Room Photos", readOnlyHint: false, destructiveHint: true, openWorldHint: false }
      },
      {
        name: "createStayPackage",
        description: "Create a new pricing package on a Stay, optionally with initial price tiers. Requires an MCP agent token scoped to the owning account. A cohost can only reuse a Direct Booking Endpoint already on the Stay.",
        inputSchema: {
          type: "object",
          properties: {
            stayId: { type: "number", description: "The Stay's EntryID" },
            packageName: { type: "string", description: "Package name" },
            description: { type: "string", description: "OPTIONAL: package description" },
            roomTypeFK: { type: "number", description: "OPTIONAL: room type id this package covers. Call getRoomTypeOptions for valid values." },
            stayRoomFK: { type: "number", description: "STRONGLY RECOMMENDED: the specific room this package covers (tbStaysRoom.EntryID). Call getMyStayRooms to find the right room id first. If omitted, the server guesses a room matching roomTypeFK, which may pick the wrong one when a Stay has multiple rooms of the same type." },
            currencyFK: { type: "number", description: "REQUIRED: the currency this package is priced in — an id from getCurrencyOptions. Packages can use any supported currency; ASK the owner which one, never assume USD. All buyPrice values are in this currency." },
            maxPax: { type: "number", description: "OPTIONAL: max occupancy for this package" },
            listed: { type: "boolean", description: "OPTIONAL: whether the package is publicly listed" },
            startDate: { type: "string", format: "date", description: "OPTIONAL: first check-in date this package is available for" },
            endDate: { type: "string", format: "date", description: "OPTIONAL: last check-in date this package is available for" },
            advertisingEndpoint: { type: "string", description: "OPTIONAL: only usable on Advertising-business-model Stays — ignored otherwise, matching the host UI which hides this field for all other business models. Check getBusinessModelOptions / the Stay's businessModelFK before setting." },
            prices: {
              type: "array",
              description: "OPTIONAL: initial price tiers. If supplied, replaces all price rows for the package. Exactly one entry per tier used: 7, 14 or 21 nights, or 1 month (days: 30).",
              items: {
                type: "object",
                properties: {
                  days: { type: "number", enum: [7, 14, 21, 30], description: "Length-of-stay tier: 7, 14 or 21 nights, or 30 for the 1-month tier (a calendar month: check-in to the same date next month, 28 to 31 nights). The only tiers the host UI supports." },
                  buyPrice: { type: "number", description: "Internal cost basis. SellPrice is NOT settable — it is always server-computed from buyPrice (buyPrice / 0.88, or = buyPrice for Advertising-model Stays), matching the host UI exactly" },
                  listed: { type: "boolean", description: "Whether this price tier is publicly listed" }
                },
                required: ["days", "buyPrice", "listed"]
              }
            }
          },
          required: ["stayId", "packageName", "currencyFK"]
        },
        annotations: { title: "Create a Pricing Package", readOnlyHint: false, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "updateStayPackage",
        description: "Update an existing pricing package on a Stay. Supplying 'prices' replaces ALL price rows for that package. Requires an MCP agent token scoped to the owning account. A cohost can only reuse a Direct Booking Endpoint already on the Stay.",
        inputSchema: {
          type: "object",
          properties: {
            stayId: { type: "number", description: "The Stay's EntryID" },
            packageId: { type: "number", description: "The package's EntryID (tbStayPackages)" },
            packageName: { type: "string" },
            description: { type: "string" },
            roomTypeFK: { type: "number", description: "Call getRoomTypeOptions for valid values." },
            stayRoomFK: { type: "number", description: "The specific room this package covers (tbStaysRoom.EntryID). Call getMyStayRooms to find valid values." },
            currencyFK: { type: "number", description: "Call getCurrencyOptions for valid values." },
            maxPax: { type: "number" },
            listed: { type: "boolean" },
            isActive: { type: "boolean", description: "OPTIONAL: archive (false) or restore (true) this package — cascades to 'listed' on all its price tiers, matching the host UI's Archive/Restore actions" },
            startDate: { type: "string", format: "date", description: "OPTIONAL: first check-in date this package is available for" },
            endDate: { type: "string", format: "date", description: "OPTIONAL: last check-in date this package is available for" },
            advertisingEndpoint: { type: "string", description: "OPTIONAL: only usable on Advertising-business-model Stays — ignored otherwise, matching the host UI which hides this field for all other business models." },
            prices: {
              type: "array",
              description: "OPTIONAL: replaces ALL price rows for this package when supplied. Exactly one entry per tier used: 7, 14 or 21 nights, or 1 month (days: 30).",
              items: {
                type: "object",
                properties: {
                  days: { type: "number", enum: [7, 14, 21, 30], description: "Length-of-stay tier: 7, 14 or 21 nights, or 30 for the 1-month tier (a calendar month: check-in to the same date next month, 28 to 31 nights)." },
                  buyPrice: { type: "number", description: "Internal cost basis. SellPrice is NOT settable — always server-computed from buyPrice" },
                  listed: { type: "boolean" }
                },
                required: ["days", "buyPrice", "listed"]
              }
            }
          },
          required: ["stayId", "packageId"]
        },
        annotations: { title: "Update a Pricing Package", readOnlyHint: false, destructiveHint: true, openWorldHint: false }
      },
      {
        name: "deleteStayPackage",
        description: "Permanently delete a pricing package and all its price tiers from a Stay. This is a hard delete (unlike room deletion, which is soft). Requires an MCP agent token scoped to the owning account.",
        inputSchema: {
          type: "object",
          properties: {
            stayId: { type: "number", description: "The Stay's EntryID" },
            packageId: { type: "number", description: "The package's EntryID (tbStayPackages) to delete" }
          },
          required: ["stayId", "packageId"]
        },
        annotations: { title: "Delete a Pricing Package", readOnlyHint: false, destructiveHint: true, openWorldHint: false }
      },
      {
        name: "getCurrencyOptions",
        description: "List valid currency ids/codes for use as a package's currencyFK.",
        inputSchema: {
          type: "object",
          properties: {}
        },
        annotations: { title: "List Currency Options", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "updateStayOrganisationalData",
        description: "Update a Stay's organisational data: address, check-in/out policy, pets/children/parking, cancellation policy, accommodation type, tourism/land-registration numbers, 'Why Choose Us' reasons, and more. Only fields supplied are changed. IMPORTANT: countryId, petsAllowedId, childrenAllowedId, parkingId, cxPolicyId, and stayTypeId are lookup IDs, NOT plain text or booleans — call getCountryOptions / getAdditionalInformationOptions / getCancellationPolicyOptions / getStayTypeOptions first to find the correct ID to send. Requires an MCP agent token scoped to the owning account. A cohost cannot change the tourism or land registration details, registered business or full payment.",
        inputSchema: {
          type: "object",
          properties: {
            stayId: { type: "number", description: "The Stay's EntryID" },
            address: { type: "string" },
            city: { type: "string" },
            state: { type: "string" },
            postCode: { type: "string" },
            countryId: { type: "string", description: "A country ID from getCountryOptions — NOT a country name." },
            checkInFrom: { type: "string" },
            checkInTo: { type: "string" },
            checkOutFrom: { type: "string" },
            checkOutTo: { type: "string" },
            earlyCheckIn: { type: "boolean" },
            lateCheckout: { type: "boolean" },
            petsAllowedId: { type: "string", description: "An optionId from getAdditionalInformationOptions(filterName='Pets Allowed') — NOT a boolean." },
            childrenAllowedId: { type: "string", description: "An optionId from getAdditionalInformationOptions(filterName='Children Allowed') — NOT a boolean." },
            parkingId: { type: "string", description: "An optionId from getAdditionalInformationOptions(filterName='Parking') — NOT a boolean." },
            cxPolicyId: { type: "string", description: "A cxPolicyId from getCancellationPolicyOptions." },
            customCxPolicyLink: { type: "string" },
            tourismNumber: { type: "string", description: "Official Tourism / Lodging registration number. Required (not blank, not N/A) when the Stay country's tourismNumberRequired flag is true in getCountryOptions, or the Stay's tourismNumberRegion is one of the listed ones, for every business model including StayDirect. The update is still saved, but a Stay that misses a registration rule (number, expiry date where required, or an expired registration) is set to Unlisted: the response then carries listed=false and listingWarning with the reason." },
            tourismNumberExpiry: { type: "string", description: "When the Tourism / Lodging registration expires, as yyyy-MM-dd. Optional (some registrations never expire); send \"\" to clear it. Some places, such as Quebec, require the expiry date on the listing. getMyStayOrganisationalData returns it as tourismNumberExpiry." },
            tourismNumberRegion: { type: "string", description: "Only for countries that list tourismNumberRegions in getCountryOptions: the region / city the Stay is in, exactly one of those names, or \"None of these\" (\"\" clears it). It decides whether a number and an expiry date are required." },
            landRegistrationNumber: { type: "string" },
            registeredBusiness: { type: "boolean", description: "Whether the Stay is officially registered for tourism/lodging" },
            stayTypeId: { type: "number", description: "A stayTypeId from getStayTypeOptions." },
            totalRooms: { type: "number" },
            checkinLocationWhat3Words: { type: "string", description: "what3words location for guest check-in" },
            reason1: { type: "string", description: "First 'Why Choose Us' reason shown to guests" },
            reason2: { type: "string" },
            reason3: { type: "string" },
            receiveReviews: { type: "boolean" },
            geoLat: { type: "number", description: "Map pin latitude" },
            geoLng: { type: "number", description: "Map pin longitude" },
            fullPayment: { type: "boolean", description: "Whether guests must pay in full up front (vs. pay on arrival). Only settable if the Stay's country allows it — check fullPaymentAllowedByCountry from getMyStayOrganisationalData first; writing true when the country doesn't allow it will be rejected." }
          },
          required: ["stayId"]
        },
        annotations: { title: "Update Stay Organisational Data", readOnlyHint: false, destructiveHint: true, openWorldHint: false }
      },
      {
        name: "updateHostBusinessProfile",
        description: "Update the host account's business profile (legal business name, VAT/business registration numbers). Applies to the account owning the MCP agent token, not a specific stay. Only fields supplied are changed. Does NOT touch bank or tax-ID details — those are not MCP-writable.",
        inputSchema: {
          type: "object",
          properties: {
            businessName: { type: "string" },
            vatNumber: { type: "string" },
            businessNumber: { type: "string" },
            entityAccount: { type: "boolean", description: "Whether the host operates as a registered business entity" }
          },
          required: []
        },
        annotations: { title: "Update My Business Profile", readOnlyHint: false, destructiveHint: true, openWorldHint: false }
      },

      {
        name: "uploadStayPhoto",
        description: "Upload a photo to one of your Stay's photo areas. Supply EXACTLY ONE of 'url' (a public https:// link, e.g. a Google Drive or Dropbox share link — the server downloads it) or 'base64' (the raw image bytes, base64-encoded — use this when you already have the image data in hand, e.g. a user attached a photo in the conversation, and have nowhere public to host it first). The photo is validated against the same minimum specs as a manual upload: JPEG, PNG, or WebP, under 20MB, and a minimum resolution that depends on area. Most areas require at least 1920x1080 landscape; 'host' requires at least 1080x1350 PORTRAIT — a landscape photo will be rejected for that area. Every upload is downscaled to fit within 2560x1440 and re-encoded server-side as WebP (stripping metadata and anything that isn't genuine image data) before storage. Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: {
          type: "object",
          properties: {
            stayId: { type: "number", description: "The Stay's EntryID (use getMyStays to find it)" },
            area: {
              type: "string",
              enum: ["listing", "main", "workspace", "host", "room"],
              description:
                "Which photo area this belongs to:\n" +
                "- 'listing': general Stay gallery photos (multiple allowed, min 1920x1080 landscape)\n" +
                "- 'main': the single hero/cover photo shown first for the Stay (min 1920x1080 landscape, replaces any existing main photo)\n" +
                "- 'workspace': coworking/workspace photos for the whole Stay (multiple allowed, min 1920x1080 landscape)\n" +
                "- 'host': a photo of the HOST/CONTACT PERSON, not the property — must be PORTRAIT orientation, min 1080x1350 (replaces any existing host photo)\n" +
                "- 'room': photos for one specific room — requires roomId (multiple allowed, min 1920x1080 landscape)"
            },
            url: { type: "string", description: "A public https:// URL the server can download the image from (e.g. a Google Drive or Dropbox share link). Supply this OR base64, not both." },
            base64: { type: "string", description: "Base64-encoded JPEG, PNG, or WebP image bytes (a data:image/...;base64,... URI prefix is also accepted and stripped automatically). Supply this OR url, not both. Under ~27MB encoded (20MB image)." },
            roomId: { type: "number", description: "Required when area is 'room' — the room's EntryID (use getMyStayRooms to find it). Ignored for other areas." }
          },
          required: ["stayId", "area"]
        },
        annotations: { title: "Upload a Stay Photo", readOnlyHint: false, destructiveHint: false, openWorldHint: false }
      },

      {
        name: "getMyStayContacts",
        description: "Get a Stay's contact/owner/manager details and social media links: owner name/email/mobile, manager (day-to-day contact person) name/email/mobile, booking email/phone/mobile, host display name, and website/Facebook/Twitter/YouTube/Instagram/TikTok/LinkedIn links. Call this before updateStayContacts so the agent knows current values. Requires NOMADSTAYS_MCP_AGENT_TOKEN. Stay owner only: not available to a cohost.",
        inputSchema: {
          type: "object",
          properties: {
            stayId: { type: "number", description: "The Stay's EntryID (use getMyStays to find it)" }
          },
          required: ["stayId"]
        },
        annotations: { title: "Get My Stay's Contacts and Social Links", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "updateStayContacts",
        description: "Update a Stay's contact/owner/manager details and social media links. Only fields supplied are changed. Requires NOMADSTAYS_MCP_AGENT_TOKEN. Stay owner only: not available to a cohost.",
        inputSchema: {
          type: "object",
          properties: {
            stayId: { type: "number", description: "The Stay's EntryID" },
            ownerName: { type: "string" },
            ownerEmail: { type: "string" },
            ownerMobile: { type: "string" },
            managerName: { type: "string", description: "The day-to-day contact person's name (not necessarily the owner)" },
            managerEmail: { type: "string" },
            managerMobile: { type: "string" },
            bookingEmail: { type: "string", description: "Email guests use to reach the Stay about bookings" },
            bookingPhone: { type: "string" },
            bookingMobile: { type: "string" },
            hostFullName: { type: "string", description: "Display name shown to guests as the host" },
            website: { type: "string" },
            facebookPage: { type: "string" },
            twitter: { type: "string", description: "X (Twitter) profile link" },
            youtube: { type: "string" },
            instagram: { type: "string" },
            tikTok: { type: "string" },
            linkedIn: { type: "string" }
          },
          required: ["stayId"]
        },
        annotations: { title: "Update Stay Contacts and Social Links", readOnlyHint: false, destructiveHint: true, openWorldHint: false }
      },
      {
        name: "getMyStayFacilities",
        description: "Get the available options AND current selections for one facility/checkbox group on a Stay — e.g. 'Languages Spoken' returns every language the platform supports plus which ones are currently selected for this Stay. Call getFacilityGroups first if you don't know the exact group name. Common groups: 'General', 'Services', 'Languages Spoken', 'Meal', 'Position', 'Remote Worker'. Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: {
          type: "object",
          properties: {
            stayId: { type: "number", description: "The Stay's EntryID" },
            group: { type: "string", description: "Exact facility group name, e.g. 'Languages Spoken', 'General', 'Services', 'Meal', 'Position', 'Remote Worker' (call getFacilityGroups for the full list)" }
          },
          required: ["stayId", "group"]
        },
        annotations: { title: "Get My Stay's Facilities", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "updateStayFacilities",
        description: "Set which options are selected for one facility/checkbox group on a Stay — e.g. which languages are spoken. facilityDetailIds is the COMPLETE replacement list: anything not included will be UNCHECKED. Call getMyStayFacilities first to see current selections and valid IDs before changing them. Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: {
          type: "object",
          properties: {
            stayId: { type: "number", description: "The Stay's EntryID" },
            group: { type: "string", description: "Exact facility group name, matching what getMyStayFacilities was called with" },
            facilityDetailIds: {
              type: "array",
              items: { type: "number" },
              description: "The FULL list of facilityDetailId values that should be selected after this call — call getMyStayFacilities first to see valid IDs. An empty array clears all selections in this group."
            }
          },
          required: ["stayId", "group", "facilityDetailIds"]
        },
        annotations: { title: "Update Stay Facilities", readOnlyHint: false, destructiveHint: true, openWorldHint: false }
      },
      {
        name: "getFacilityGroups",
        description: "List every facility/checkbox group name that exists on the platform (e.g. 'Languages Spoken', 'General', 'Services', 'Meal', 'Position', 'Remote Worker'). Call this first if you don't already know the exact group name to pass to getMyStayFacilities/updateStayFacilities. Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: { type: "object", properties: {}, required: [] },
        annotations: { title: "List Facility Groups", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "getStayTypeOptions",
        description: "List valid values for a Stay's 'Main Accommodation Type' (stayTypeId in updateStayOrganisationalData). Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: { type: "object", properties: {}, required: [] },
        annotations: { title: "List Accommodation Type Options", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "getCountryOptions",
        description: "List valid values for a Stay's country (countryId in updateStayOrganisationalData), with each country's name and 2-letter code, and the application rules: vatNumberRequired, tourismNumberRequired (whole country), tourismNumberRegions (regions that need a tourism number where the whole country does not; ask the owner which applies and send it as tourismNumberRegion), tourismExpiryRequired / tourismExpiryRegions (where the registration's expiry date is required too; send tourismNumberExpiry) and bookingModelsRestricted. Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: { type: "object", properties: {}, required: [] },
        annotations: { title: "List Country Options", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "getCancellationPolicyOptions",
        description: "List valid values for a Stay's cancellation policy (cxPolicyId in updateStayOrganisationalData). Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: { type: "object", properties: {}, required: [] },
        annotations: { title: "List Cancellation Policy Options", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "getAdditionalInformationOptions",
        description: "List valid values for one of the Additional Information picklists used in updateStayOrganisationalData: Children Allowed, Pets Allowed, or Parking. These are NOT booleans — they're lookup IDs (e.g. 'Yes', 'No', 'On Request') — call this to find the right value before writing petsAllowedId/childrenAllowedId/parkingId. Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: {
          type: "object",
          properties: {
            filterName: { type: "string", enum: ["Children Allowed", "Pets Allowed", "Parking"], description: "Which picklist to fetch options for" }
          },
          required: ["filterName"]
        },
        annotations: { title: "List Children, Pets and Parking Options", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "getBusinessModelOptions",
        description: "List valid values for a Stay's listing/business model (businessModelId, read-only — displayed on the Stay but not editable via MCP or the host UI itself). Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: { type: "object", properties: {}, required: [] },
        annotations: { title: "List Business Model Options", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "getMyStayPhotos",
        description: "Get every current photo for a Stay across all areas (listing gallery, main/hero, workspace/coworking gallery, host), each as a full https:// CDN URL an agent can view directly (not just a filename). Call this before deleteStayPhoto or reorderStayPhotos to see current filenames. Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: {
          type: "object",
          properties: {
            stayId: { type: "number", description: "The Stay's EntryID (use getMyStays to find it)" }
          },
          required: ["stayId"]
        },
        annotations: { title: "List My Stay's Photos", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "deleteStayPhoto",
        description: "Delete one photo from a Stay. Call getMyStayPhotos first to find the exact fileName. Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: {
          type: "object",
          properties: {
            stayId: { type: "number", description: "The Stay's EntryID" },
            area: { type: "string", enum: ["listing", "main", "workspace", "host"], description: "Which photo area the file belongs to (room photos aren't supported by this tool — manage those via updateStayRoom)" },
            fileName: { type: "string", description: "The exact file name from getMyStayPhotos, e.g. '69bdf22cdb0c43a7be3e825a0a3a2074.jpg'" }
          },
          required: ["stayId", "area", "fileName"]
        },
        annotations: { title: "Delete a Stay Photo", readOnlyHint: false, destructiveHint: true, openWorldHint: false }
      },
      {
        name: "reorderStayPhotos",
        description: "Change the display order of a Stay's listing or workspace photo gallery. fileNames must be the FULL current gallery (same set of files, just reordered) — call getMyStayPhotos first. This only reorders; it cannot add or remove photos. Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: {
          type: "object",
          properties: {
            stayId: { type: "number", description: "The Stay's EntryID" },
            area: { type: "string", enum: ["listing", "workspace"], description: "Only these two areas support reordering" },
            fileNames: {
              type: "array",
              items: { type: "string" },
              description: "The complete gallery file names in the new desired order — must match the current set exactly (call getMyStayPhotos first)"
            }
          },
          required: ["stayId", "area", "fileNames"]
        },
        annotations: { title: "Reorder Stay Photos", readOnlyHint: false, destructiveHint: true, openWorldHint: false }
      },

      {
        name: "getProductInfo",
        description: "Look up a Nomad Stays product's price and purchasability — currently only product 8, the Stay Application fee (EUR 39). Returns isWaivedForCaller: true if the caller is already a Stay Partner re-applying, in which case there's nothing to pay and purchaseProduct will process the waiver automatically. Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: {
          type: "object",
          properties: {
            productId: { type: "number", description: "The product's EntryID — use 8 for the Stay Application fee" }
          },
          required: ["productId"]
        },
        annotations: { title: "Get Product Price", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "purchaseProduct",
        description: "Start a purchase of a Nomad Stays product on the caller's own behalf. If the caller already qualifies for a waiver (e.g. an existing Stay Partner re-applying), this resolves immediately with no payment step and returns status 'waived'. Otherwise it returns a checkoutUrl hosted on nomadstays.com — you must hand this URL to the member and ask them to open it in their own browser and pay; you cannot complete payment on their behalf. Poll getPurchaseStatus with the returned saleId afterwards to find out when it's actually paid. Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: {
          type: "object",
          properties: {
            productId: { type: "number", description: "The product's EntryID — use 8 for the Stay Application fee" },
            applicationId: { type: "number", description: "Optional: if this purchase is paying a Stay Application's fee, pass its applicationId (from createStayApplication) so the payment is applied back to that application automatically once paid" }
          },
          required: ["productId"]
        },
        annotations: { title: "Start a Product Purchase", readOnlyHint: false, destructiveHint: true, openWorldHint: false }
      },
      {
        name: "getPurchaseStatus",
        description: "Check whether a purchase has been paid. Only ever reports 'paid' after a fresh server-side check against the payment provider — never trust the member's own claim that they've paid, always poll this instead. Possible statuses: pending, paid, failed, waived. Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: {
          type: "object",
          properties: {
            saleId: { type: "string", description: "The saleId returned by purchaseProduct" }
          },
          required: ["saleId"]
        },
        annotations: { title: "Check Purchase Status", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },

      {
        name: "listStayApplications",
        description: "List the caller's Stay Applications (draft and submitted), each with a nextAction hint telling you what's needed next (provide_applicant_details, provide_property_details, pay_application_fee, submit, awaiting_review, or accepted). Call this to find an in-progress application's applicationId before resuming it. Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: {
          type: "object",
          properties: {},
          required: []
        },
        _meta: listCardsWidgetMeta,
        annotations: { title: "List My Stay Applications", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "getStayApplication",
        description: "Get the full current state of one Stay Application, including a nextAction hint and (if incomplete) a missingFields list naming exactly which required fields are still empty. Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: {
          type: "object",
          properties: {
            applicationId: { type: "number", description: "The application's ID (use listStayApplications to find it)" }
          },
          required: ["applicationId"]
        },
        annotations: { title: "Get a Stay Application", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "createStayApplication",
        description: "Start a new Stay Application for the caller. Any fields can be supplied now or filled in later via saveStayApplication — the applicant's name defaults from their Nomad Stays profile if not supplied. Call getCountryOptions and getBusinessModelOptions first to resolve stayCountryId/postalCountryId/businessModelId, since country-specific rules (VAT number, tourism number, permitted business models) are enforced server-side and rejections name the specific field/reason. Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: {
          type: "object",
          properties: {
            applicantFirstName: { type: "string", description: "Overrides the profile default for this application only — does not change the member's profile" },
            applicantLastName: { type: "string", description: "Overrides the profile default for this application only — does not change the member's profile" },
            applicantEmail: { type: "string" },
            mobile: { type: "string" },
            businessName: { type: "string" },
            street: { type: "string" },
            city: { type: "string" },
            state: { type: "string" },
            zip: { type: "string" },
            postalCountryId: { type: "number", description: "tbCountry.CountryId for the applicant's billing/postal address — used only to check whether a VAT number is required, and stored on the member's business profile (not on the application itself). Use getCountryOptions to find a value." },
            vatNumber: { type: "string", description: "Required if the postal country's vatNumberRequired flag is true (see getCountryOptions)" },
            stayName: { type: "string" },
            stayCountryId: { type: "number", description: "tbCountry.CountryId for where the Stay is actually located — this is the country the application itself is filed under. Use getCountryOptions to find a value." },
            tourismNumber: { type: "string", description: "Official Tourism / Lodging number (not blank, not N/A). Required if the stay country's tourismNumberRequired flag is true, or if tourismNumberRegion is one of the country's tourismNumberRegions (see getCountryOptions)." },
            tourismNumberRegion: { type: "string", description: "Only when the stay country lists tourismNumberRegions in getCountryOptions (countries where only some regions need a number): the region the Stay is in, exactly one of those names, or \"None of these\". Required before submit there (missingFields lists it). If it is a listed region, tourismNumber becomes required (not blank, not N/A); send both in the same call." },
            tourismNumberExpiry: { type: "string", description: "Registration expiry date as yyyy-MM-dd (\"\" clears it). Required where getCountryOptions shows tourismExpiryRequired for the country, or lists the chosen tourismNumberRegion in tourismExpiryRegions (e.g. Quebec). An expired date is refused; a missing one appears in missingFields." },
            businessModelId: { type: "number", description: "tbBusinessModel.EntryID — use getBusinessModelOptions. If the stay country's bookingModelsRestricted flag is true, only a 'StayDirect'-prefixed model is accepted." },
            monthlyPrice: { type: "string", description: "Indicative monthly wholesale price in US dollars (USD) — the application is always priced in USD. Packages are priced in the owner's chosen currency later, after approval." },
            availabilitySupplier: { type: "string" },
            hasKitchen: { type: "boolean" },
            laundryFacilities: { type: "string", enum: ["No", "On Premises", "Nearby"] },
            workFacilities: { type: "string", enum: ["None", "Both", "In Room", "CoWorking Space"] },
            downloadSpeed: { type: "string" },
            numberOfRooms: { type: "string" },
            website: { type: "string" },
            comments: { type: "string" }
          },
          required: []
        },
        annotations: { title: "Start a Stay Application", readOnlyHint: false, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "saveStayApplication",
        description: "Update any subset of fields on an existing, not-yet-submitted Stay Application. Same field set and validation rules as createStayApplication — only pass the fields you're changing. Fails with a 409 if the application has already been submitted. Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: {
          type: "object",
          properties: {
            applicationId: { type: "number", description: "The application's ID" },
            applicantFirstName: { type: "string" },
            applicantLastName: { type: "string" },
            applicantEmail: { type: "string" },
            mobile: { type: "string" },
            businessName: { type: "string" },
            street: { type: "string" },
            city: { type: "string" },
            state: { type: "string" },
            zip: { type: "string" },
            postalCountryId: { type: "number", description: "tbCountry.CountryId — used only for the VAT check, stored on the business profile, not on the application. Use getCountryOptions." },
            vatNumber: { type: "string" },
            stayName: { type: "string" },
            stayCountryId: { type: "number", description: "tbCountry.CountryId — the country the application itself is filed under. Use getCountryOptions." },
            tourismNumber: { type: "string" },
            tourismNumberRegion: { type: "string", description: "Only when the stay country lists tourismNumberRegions in getCountryOptions (countries where only some regions need a number): the region the Stay is in, exactly one of those names, or \"None of these\". Required before submit there (missingFields lists it). If it is a listed region, tourismNumber becomes required (not blank, not N/A); send both in the same call." },
            tourismNumberExpiry: { type: "string", description: "Registration expiry date as yyyy-MM-dd (\"\" clears it). Required where getCountryOptions shows tourismExpiryRequired for the country, or lists the chosen tourismNumberRegion in tourismExpiryRegions (e.g. Quebec). An expired date is refused; a missing one appears in missingFields." },
            businessModelId: { type: "number", description: "tbBusinessModel.EntryID — use getBusinessModelOptions." },
            monthlyPrice: { type: "string", description: "Indicative monthly wholesale price in US dollars (USD) — the application is always priced in USD. Packages are priced in the owner's chosen currency later, after approval." },
            availabilitySupplier: { type: "string" },
            hasKitchen: { type: "boolean" },
            laundryFacilities: { type: "string", enum: ["No", "On Premises", "Nearby"] },
            workFacilities: { type: "string", enum: ["None", "Both", "In Room", "CoWorking Space"] },
            downloadSpeed: { type: "string" },
            numberOfRooms: { type: "string" },
            website: { type: "string" },
            comments: { type: "string" }
          },
          required: ["applicationId"]
        },
        annotations: { title: "Update a Stay Application", readOnlyHint: false, destructiveHint: true, openWorldHint: false }
      },
      {
        name: "submitStayApplication",
        description: "Submit a completed Stay Application for human review. Rejects with a missingFields list if any required field is still empty, or a 409 if the Application Fee hasn't been paid/waived yet (call purchaseProduct with productId 8 and applicationId first). There is no partial/optimistic submission — everything required must already be in place. On success the application moves to human review; nothing further is needed from the agent. Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: {
          type: "object",
          properties: {
            applicationId: { type: "number", description: "The application's ID" }
          },
          required: ["applicationId"]
        },
        annotations: { title: "Submit a Stay Application", readOnlyHint: false, destructiveHint: true, openWorldHint: false }
      },

      {
        name: "listExperienceApplications",
        description: "List the caller's Experience Applications (draft and submitted), each with a nextAction hint telling you what's needed next (provide_applicant_details, provide_experience_details, pay_application_fee, submit, awaiting_review, or accepted). Call this to find an in-progress application's applicationId before resuming it. Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: {
          type: "object",
          properties: {},
          required: []
        },
        _meta: listCardsWidgetMeta,
        annotations: { title: "List My Experience Applications", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "getExperienceApplication",
        description: "Get the full current state of one Experience Application, including a nextAction hint and (if incomplete) a missingFields list naming exactly which required fields are still empty. Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: {
          type: "object",
          properties: {
            applicationId: { type: "number", description: "The application's ID (use listExperienceApplications to find it)" }
          },
          required: ["applicationId"]
        },
        annotations: { title: "Get an Experience Application", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "createExperienceApplication",
        description: "Start a new Experience Application for the caller. Any fields can be supplied now or filled in later via saveExperienceApplication — the applicant's name defaults from their Nomad Stays profile if not supplied. Call getCountryOptions and getBusinessModelOptions first to resolve experienceCountryId/postalCountryId/businessModelId, since country-specific rules (VAT number, tourism number, permitted business models) are enforced server-side and rejections name the specific field/reason. Experiences must run a minimum of 4 days. Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: {
          type: "object",
          properties: {
            applicantFirstName: { type: "string", description: "Overrides the profile default for this application only — does not change the member's profile" },
            applicantLastName: { type: "string", description: "Overrides the profile default for this application only — does not change the member's profile" },
            applicantEmail: { type: "string" },
            mobile: { type: "string" },
            businessName: { type: "string" },
            street: { type: "string" },
            city: { type: "string" },
            state: { type: "string" },
            zip: { type: "string" },
            postalCountryId: { type: "number", description: "tbCountry.CountryId for the applicant's billing/postal address — used only to check whether a VAT number is required, and stored on the member's business profile (not on the application itself). Use getCountryOptions to find a value." },
            vatNumber: { type: "string", description: "Required if the postal country's vatNumberRequired flag is true (see getCountryOptions)" },
            experienceName: { type: "string" },
            experienceCountryId: { type: "number", description: "tbCountry.CountryId for where the experience actually takes place — this is the country the application itself is filed under. Use getCountryOptions to find a value." },
            tourismNumber: { type: "string", description: "Official Tourism number (not blank, not N/A). Required if the experience country's tourismNumberRequired flag is true, or if tourismNumberRegion is one of the country's tourismNumberRegions (see getCountryOptions)." },
            tourismNumberRegion: { type: "string", description: "Only when the experience country lists tourismNumberRegions in getCountryOptions (countries where only some regions need a number): the region the Experience runs in, exactly one of those names, or \"None of these\". Required before submit there (missingFields lists it). If it is a listed region, tourismNumber becomes required (not blank, not N/A); send both in the same call." },
            tourismNumberExpiry: { type: "string", description: "Registration expiry date as yyyy-MM-dd (\"\" clears it). Required where getCountryOptions shows tourismExpiryRequired for the country, or lists the chosen tourismNumberRegion in tourismExpiryRegions (e.g. Quebec). An expired date is refused; a missing one appears in missingFields." },
            businessModelId: { type: "number", description: "tbBusinessModel.EntryID — use getBusinessModelOptions. If the experience country's bookingModelsRestricted flag is true, only a 'StayDirect'-prefixed model is accepted." },
            monthlyPrice: { type: "string", description: "Price per person (USD)" },
            hasInsurance: { type: "boolean" },
            availabilitySupplier: { type: "string" },
            hasKitchen: { type: "boolean" },
            laundryFacilities: { type: "string", enum: ["No", "On Premises", "Nearby"] },
            workFacilities: { type: "string", enum: ["None", "Both", "In Room", "CoWorking Space"] },
            downloadSpeed: { type: "string" },
            description: { type: "string" },
            daysQty: { type: "string", description: "Minimum 4 days, enforced server-side" },
            maxPax: { type: "string", description: "Maximum participants" },
            overnightLocationsQty: { type: "string" },
            website: { type: "string" },
            comments: { type: "string" }
          },
          required: []
        },
        annotations: { title: "Start an Experience Application", readOnlyHint: false, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "saveExperienceApplication",
        description: "Update any subset of fields on an existing, not-yet-submitted Experience Application. Same field set and validation rules as createExperienceApplication — only pass the fields you're changing. Fails with a 409 if the application has already been submitted. Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: {
          type: "object",
          properties: {
            applicationId: { type: "number", description: "The application's ID" },
            applicantFirstName: { type: "string" },
            applicantLastName: { type: "string" },
            applicantEmail: { type: "string" },
            mobile: { type: "string" },
            businessName: { type: "string" },
            street: { type: "string" },
            city: { type: "string" },
            state: { type: "string" },
            zip: { type: "string" },
            postalCountryId: { type: "number", description: "tbCountry.CountryId — used only for the VAT check, stored on the business profile, not on the application. Use getCountryOptions." },
            vatNumber: { type: "string" },
            experienceName: { type: "string" },
            experienceCountryId: { type: "number", description: "tbCountry.CountryId — the country the application itself is filed under. Use getCountryOptions." },
            tourismNumber: { type: "string" },
            tourismNumberRegion: { type: "string", description: "Only when the experience country lists tourismNumberRegions in getCountryOptions (countries where only some regions need a number): the region the Experience runs in, exactly one of those names, or \"None of these\". Required before submit there (missingFields lists it). If it is a listed region, tourismNumber becomes required (not blank, not N/A); send both in the same call." },
            tourismNumberExpiry: { type: "string", description: "Registration expiry date as yyyy-MM-dd (\"\" clears it). Required where getCountryOptions shows tourismExpiryRequired for the country, or lists the chosen tourismNumberRegion in tourismExpiryRegions (e.g. Quebec). An expired date is refused; a missing one appears in missingFields." },
            businessModelId: { type: "number", description: "tbBusinessModel.EntryID — use getBusinessModelOptions." },
            monthlyPrice: { type: "string" },
            hasInsurance: { type: "boolean" },
            availabilitySupplier: { type: "string" },
            hasKitchen: { type: "boolean" },
            laundryFacilities: { type: "string", enum: ["No", "On Premises", "Nearby"] },
            workFacilities: { type: "string", enum: ["None", "Both", "In Room", "CoWorking Space"] },
            downloadSpeed: { type: "string" },
            description: { type: "string" },
            daysQty: { type: "string", description: "Minimum 4 days, enforced server-side" },
            maxPax: { type: "string" },
            overnightLocationsQty: { type: "string" },
            website: { type: "string" },
            comments: { type: "string" }
          },
          required: ["applicationId"]
        },
        annotations: { title: "Update an Experience Application", readOnlyHint: false, destructiveHint: true, openWorldHint: false }
      },
      {
        name: "submitExperienceApplication",
        description: "Submit a completed Experience Application for human review. Rejects with a missingFields list if any required field is still empty, or a 409 if the Application Fee hasn't been paid/waived yet (call purchaseProduct with productId 9 and applicationId first — Experience uses product 9, NOT product 8). There is no partial/optimistic submission. On success the application moves to human review. Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: {
          type: "object",
          properties: {
            applicationId: { type: "number", description: "The application's ID" }
          },
          required: ["applicationId"]
        },
        annotations: { title: "Submit an Experience Application", readOnlyHint: false, destructiveHint: true, openWorldHint: false }
      },

      {
        name: "quoteStayBooking",
        description: "Get a server-computed price and availability quote for booking a Stay package on the caller's own behalf. Price is always re-derived from the package's actual pricing tiers — never trust or reuse a price shown elsewhere. Picks the largest price tier whose length is <= the requested nights (e.g. 10 nights against the 7, 14 and 21-night and 1-month tiers uses the 7-night tier's rate), falling back to the smallest tier if the stay is shorter than all of them. Returns a quoteId valid for about 15 minutes — call bookStay with it to actually create the booking and get a payment link. Requires the caller's token to carry the 'bookings' OAuth scope (McpMember role), separate from the listings-management 'McpAgent' scope other tools here use.",
        inputSchema: {
          type: "object",
          properties: {
            packageId: { type: "number", description: "The Stay package's ID (from getPackages or search/browse tools)" },
            checkIn: { type: "string", description: "Check-in date, YYYY-MM-DD" },
            checkOut: { type: "string", description: "Check-out date, YYYY-MM-DD" },
            rooms: { type: "number", description: "Number of rooms to book. Defaults to 1." },
            adults: { type: "number", description: "Number of adult guests. Defaults to 1." },
            children: { type: "number", description: "Number of child guests. Defaults to 0." },
            pets: { type: "number", description: "Number of pets. Defaults to 0." }
          },
          required: ["packageId", "checkIn", "checkOut"]
        },
        _meta: bookingWidgetMeta,
        annotations: { title: "Get a Booking Quote", readOnlyHint: false, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "bookStay",
        description: "Create a real booking from a quoteId returned by quoteStayBooking, and return a hosted checkoutUrl. The quote's price/availability is re-validated server-side one more time before the booking is created — a stale or expired quote will be rejected with a message to call quoteStayBooking again. You MUST send the checkoutUrl to the member and tell them to open it in their own browser to pay — you cannot complete this payment on their behalf, and no card details ever pass through you. Requires NOMADSTAYS_MCP_AGENT_TOKEN with the 'bookings' scope.",
        inputSchema: {
          type: "object",
          properties: {
            quoteId: { type: "string", description: "The quoteId returned by quoteStayBooking" },
            contactName: { type: "string", description: "Guest's full name for the booking. Defaults to the member's account name if omitted." },
            contactEmail: { type: "string", description: "Contact email for the booking. Defaults to the member's account email if omitted." },
            contactPhone: { type: "string", description: "Contact phone number for the booking." },
            specialRequest: { type: "string", description: "Any special request to pass along to the Stay." }
          },
          required: ["quoteId"]
        },
        _meta: bookingWidgetMeta,
        annotations: { title: "Book a Stay", readOnlyHint: false, destructiveHint: true, openWorldHint: false }
      },
      {
        name: "createStayEnquiry",
        description: "Send an enquiry about a Stay that can't be booked right now — for example quoteStayBooking finds no bookable package, or the Stay page says it isn't bookable online. The enquiry goes to the Nomad Stays team, who check availability with the Stay and reply to the member by email (usually within one working day). The member's name and email come from their Nomad Stays account; do not ask for them. Only send an enquiry the member has asked for, and include what they told you (who is travelling, work needs, questions). Use bookStay instead whenever a quote succeeds. Requires the 'bookings' scope.",
        inputSchema: {
          type: "object",
          properties: {
            stayId: { type: "number", description: "The Stay's ID (EntryId), as returned by the search tools or getStayByID" },
            message: { type: "string", description: "The member's enquiry, up to 2000 characters" },
            arrivalDate: { type: "string", description: "Preferred arrival date, YYYY-MM-DD (optional)" },
            nights: { type: "number", description: "Number of nights, 1-365 (optional)" }
          },
          required: ["stayId", "message"]
        },
        annotations: { title: "Enquire About a Stay", readOnlyHint: false, destructiveHint: false, openWorldHint: true }
      },
      {
        name: "getBookingStatus",
        description: "Check a Stay booking's real payment status by PNR. Status is always freshly re-verified against Airwallex directly if not already confirmed paid — never trust a client-supplied claim of success. Only ever returns bookings owned by the caller's own account. Requires NOMADSTAYS_MCP_AGENT_TOKEN with the 'bookings' scope.",
        inputSchema: {
          type: "object",
          properties: {
            pnr: { type: "string", description: "The booking reference (PNR) returned by bookStay" }
          },
          required: ["pnr"]
        },
        _meta: bookingWidgetMeta,
        annotations: { title: "Check Booking Status", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "listMyBookings",
        description: "List all Stay bookings owned by the caller's own account, most recent first, with each one's current status. Each booking includes needsAction: true if it's still unpaid, with a ready-to-use checkoutUrl — call this proactively (e.g. at the start of a session, or when the member asks what's pending) and surface any needsAction bookings to the member, since there is no other way for them to be notified of an incomplete booking through this connection. Requires NOMADSTAYS_MCP_AGENT_TOKEN with the 'bookings' scope.",
        inputSchema: {
          type: "object",
          properties: {},
          required: []
        },
        _meta: listCardsWidgetMeta,
        annotations: { title: "List My Bookings", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "getCancellationOptions",
        description: "Check whether one of the caller's own paid Stay bookings can still be cancelled under the Stay's cancellation policy, and what the member would get back. Returns state (open, request_only, expired, non_refundable, started, cancelled, request_pending), canCancel, cancellationType (refund, credit, request or none), deadlineUtc, message and onCancel (what cancelling would do). Always call this first and tell the member the message and onCancel text before offering cancelBooking. When state is expired, tell the member the cancellation period has expired; do not offer cancelBooking. Requires the 'bookings' scope.",
        inputSchema: {
          type: "object",
          properties: {
            pnr: { type: "string", description: "The booking reference (PNR), as returned by bookStay or listMyBookings" }
          },
          required: ["pnr"]
        },
        annotations: { title: "Check Cancellation Options", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "cancelBooking",
        description: "Cancel one of the caller's own paid Stay bookings under the Stay's cancellation policy. Only call this after getCancellationOptions returned canCancel: true, you have told the member its message and onCancel text, and the member has explicitly said they want to cancel; pass confirm: true. Cancelling can't be undone online. A refund or credit of the booking fee goes to the member's Nomad Stays wallet automatically. For a Custom policy (cancellationType 'request') this only sends a request to the Nomad Stays team and the Stay, and the booking stays active until they reply by email. The member, the Stay and the Nomad Stays team are emailed either way. Requires the 'bookings' scope.",
        inputSchema: {
          type: "object",
          properties: {
            pnr: { type: "string", description: "The booking reference (PNR) to cancel" },
            confirm: { type: "boolean", description: "Must be true, and only once the member has explicitly agreed to cancel" },
            reason: { type: "string", description: "The member's reason for cancelling, if they gave one (optional, up to 1000 characters)" }
          },
          required: ["pnr", "confirm"]
        },
        annotations: { title: "Cancel a Booking", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
      },

      {
        name: "listCoworkingApplications",
        description: "List the caller's Coworking Applications (draft and submitted), each with a nextAction hint (provide_coworking_details, submit, awaiting_review, or accepted). Coworking has no Application Fee, so unlike Stay/Experience there is no pay_application_fee step. Call this to find an in-progress application's applicationId before resuming it. Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: {
          type: "object",
          properties: {},
          required: []
        },
        _meta: listCardsWidgetMeta,
        annotations: { title: "List My Coworking Applications", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "getCoworkingApplication",
        description: "Get the full current state of one Coworking Application, including a nextAction hint and (if incomplete) a missingFields list naming exactly which required fields are still empty. Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: {
          type: "object",
          properties: {
            applicationId: { type: "number", description: "The application's ID (use listCoworkingApplications to find it)" }
          },
          required: ["applicationId"]
        },
        annotations: { title: "Get a Coworking Application", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "createCoworkingApplication",
        description: "Start a new Coworking Application for the caller. Much simpler than the Stay/Experience applications: no VAT/tourism-number/business-model rules, no Application Fee, and no billing step at all — once coworkingName, applicantName, applicantEmail, city and country are present, nextAction goes straight to 'submit'. Call getCountryOptions first to find a valid country name (must be the exact tbCountry.CountryName, not an ID). Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: {
          type: "object",
          properties: {
            coworkingName: { type: "string" },
            applicantName: { type: "string" },
            applicantEmail: { type: "string" },
            telephone: { type: "string" },
            address: { type: "string" },
            city: { type: "string" },
            country: { type: "string", description: "Exact tbCountry.CountryName (not a country ID) — use getCountryOptions and take the countryName field. Must not be a sanctioned country." },
            website: { type: "string" }
          },
          required: []
        },
        annotations: { title: "Start a Coworking Application", readOnlyHint: false, destructiveHint: false, openWorldHint: false }
      },
      {
        name: "saveCoworkingApplication",
        description: "Update any subset of fields on an existing, not-yet-submitted Coworking Application. Same field set and validation rules as createCoworkingApplication — only pass the fields you're changing. Fails with a 409 if the application has already been submitted. Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: {
          type: "object",
          properties: {
            applicationId: { type: "number", description: "The application's ID" },
            coworkingName: { type: "string" },
            applicantName: { type: "string" },
            applicantEmail: { type: "string" },
            telephone: { type: "string" },
            address: { type: "string" },
            city: { type: "string" },
            country: { type: "string", description: "Exact tbCountry.CountryName (not a country ID) — use getCountryOptions." },
            website: { type: "string" }
          },
          required: ["applicationId"]
        },
        annotations: { title: "Update a Coworking Application", readOnlyHint: false, destructiveHint: true, openWorldHint: false }
      },
      {
        name: "submitCoworkingApplication",
        description: "Submit a completed Coworking Application for human review. Rejects with a missingFields list if any required field is still empty. There is no Application Fee to pay for Coworking, so — unlike submitStayApplication/submitExperienceApplication — this never returns a pay_application_fee/409-unpaid response. On success the application moves to human review. Requires NOMADSTAYS_MCP_AGENT_TOKEN.",
        inputSchema: {
          type: "object",
          properties: {
            applicationId: { type: "number", description: "The application's ID" }
          },
          required: ["applicationId"]
        },
        annotations: { title: "Submit a Coworking Application", readOnlyHint: false, destructiveHint: true, openWorldHint: false }
      }
    ]
  };
  });

  return server;
}

// Single shared instance for stdio mode (main()'s non-HTTP branch) and the module-level
// default export, both of which are genuinely single-connection for the process's lifetime —
// only the HTTP /mcp handler needs a fresh instance per request (createServer() called there).
const server = createServer();


/**
 * Start the server using stdio transport for local development
 * or HTTP transport for remote access (Coolify container).
 */
async function main() {
    const port = process.env.PORT || process.env.HTTP_PORT;

    if (port) {
      // HTTP mode for the Coolify-hosted container - provides REST API endpoints only
      const app = express();
      // Trust exactly one hop (Coolify's reverse proxy) so req.ip resolves to the real client
      // IP from X-Forwarded-For. `true` (trust every hop) previously let a caller spoof its own
      // X-Forwarded-For and forge whatever IP it wanted — express-rate-limit refuses to start
      // with that setting for exactly this reason (ERR_ERL_PERMISSIVE_TRUST_PROXY), since a
      // spoofed IP defeats the per-IP throttles below entirely.
      app.set('trust proxy', 1);
        
        // JSON body parser middleware
        // 27mb accommodates uploadStayPhoto's base64 payloads: a 20MB image (the app's own
        // max) becomes ~27MB once base64-encoded, plus JSON/field overhead.
        //
        // That large limit is only for AUTHENTICATED callers. This listener is public, so any
        // request without an Authorization Bearer header is capped at 1 MB (413 beyond that).
        const UNAUTH_BODY_LIMIT_BYTES = 1024 * 1024;
        const largeJson = express.json({ limit: '27mb' });
        const smallJson = express.json({ limit: UNAUTH_BODY_LIMIT_BYTES });
        app.use((req, res, next) => {
            const hasBearer = typeof req.headers['authorization'] === 'string'
                && /^Bearer\s+\S+/i.test(req.headers['authorization']);
            if (hasBearer) return largeJson(req, res, next);
            const declared = Number(req.headers['content-length'] ?? 0);
            if (Number.isFinite(declared) && declared > UNAUTH_BODY_LIMIT_BYTES) {
                res.status(413).json({ error: 'Payload too large' });
                return;
            }
            // Also enforces the cap for chunked bodies with no Content-Length (body-parser -> 413).
            return smallJson(req, res, next);
        });
        
        // Initialize request logger for tracking AI Agent visits
        const connectionString = process.env.NOMADSTAYS_DB_CONNECTION || '';
        const requestLogger = new MCPRequestLogger(connectionString);
        
        // Add tracking middleware BEFORE routes
        app.use(createTrackingMiddleware(requestLogger));
        
        // CORS middleware - apply to all responses
        //
        // Only allowlisted browser origins get Access-Control-Allow-Origin at all — there used
        // to be an `else` branch sending `*` to every other origin (commented "Allow all origins
        // for API testing"), which undermined the allowlist above it and was also spec-invalid
        // in combination with Access-Control-Allow-Credentials: true below (browsers refuse a
        // credentialed response when the origin echoed back is a literal `*`, so it silently
        // didn't even work for its stated purpose). Non-browser MCP clients (Claude.ai, ChatGPT,
        // curl, server-to-server calls) don't enforce CORS at all, so removing the wildcard only
        // closes off malicious browser-based cross-origin use of a signed-in user's cookies —
        // it doesn't block any legitimate agent traffic, which was never CORS-gated to begin with.
        app.use((req, res, next) => {
            const allowedOrigins = ALLOWED_ORIGINS;
            const origin = req.headers.origin;
            if (origin && allowedOrigins.includes(origin)) {
                res.header('Access-Control-Allow-Origin', origin);
                res.header('Access-Control-Allow-Credentials', 'true');
            }
            res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
            res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, mcp-protocol-version');
            res.header('Cache-Control', 'no-cache');
            if (req.method === 'OPTIONS') {
                res.sendStatus(200);
                return;
            }
            next();
        });
        
        // RFC 9728 protected resource metadata — tells MCP clients (Claude.ai, ChatGPT) which
        // authorization server issues tokens for this resource server, so they can run the
        // OAuth flow themselves when a protected tool call gets a 401. Served unconditionally,
        // not just as a fallback to the WWW-Authenticate header, since the MCP spec (2025-11-25)
        // requires clients to support proactive well-known-URI discovery too.
        const protectedResourceMetadata = {
            resource: RESOURCE_URI,
            authorization_servers: ["https://nomadstays.com"],
        };
        app.get('/.well-known/oauth-protected-resource', (req, res) => {
            res.json(protectedResourceMetadata);
        });
        app.get('/.well-known/oauth-protected-resource/mcp', (req, res) => {
            res.json(protectedResourceMetadata);
        });

        // OpenAI ChatGPT Apps SDK submission portal domain-verification challenge.
        // The portal generates a token when you enter this domain during "With MCP"
        // submission and expects it served back as plain text (not JSON/HTML) at this
        // exact path. Set OPENAI_APPS_CHALLENGE_TOKEN in Coolify once the portal shows
        // it — no redeploy needed for a token rotation, just update the env var.
        app.get('/.well-known/openai-apps-challenge', (req, res) => {
            const token = process.env.OPENAI_APPS_CHALLENGE_TOKEN;
            if (!token) {
                res.status(404).send('Not found');
                return;
            }
            res.type('text/plain').send(token);
        });

        // Health check endpoint
        app.get('/health', (req, res) => {
            res.json({ 
                status: 'ok', 
                service: 'nomadstays-mcp-server',
                timestamp: new Date().toISOString(),
                version: SERVER_VERSION,
                transport: 'streamable-http',
                endpoints: {
                    mcp: '/mcp',
                    health: '/health'
                }
            });
        });

        // Initialize and add stats endpoints for tracking analytics
        const statsEndpoints = createStatsEndpoints(requestLogger);
        // Stats expose usage analytics: off (404) unless MCP_STATS_KEY is set, and then only for
        // callers presenting the same value in X-Stats-Key (constant-time compare).
        app.use('/api/mcp/stats', (req, res, next) => {
            const expected = process.env.MCP_STATS_KEY;
            if (!expected) { res.status(404).json({ error: 'Not found' }); return; }
            const provided = req.headers['x-stats-key'];
            if (typeof provided !== 'string' || !safeEqual(provided, expected)) {
                res.status(401).json({ error: 'Unauthorized' });
                return;
            }
            next();
        });
        app.get('/api/mcp/stats/daily', statsEndpoints.getDailyStats);
        app.get('/api/mcp/stats/tools', statsEndpoints.getToolStats);
        app.get('/api/mcp/stats/detailed', statsEndpoints.getDetailedStats);

        // MCP Streamable HTTP endpoint - the modern transport, backed by the SDK's own
        // StreamableHTTPServerTransport rather than a hand-rolled JSON-RPC switch, so every
        // tool registered via server.setRequestHandler (ListToolsRequestSchema /
        // CallToolRequestSchema) is automatically dispatched here with no duplication.
        //
        // Stateless mode (sessionIdGenerator: undefined) requires a FRESH transport per
        // request — reusing one instance across requests causes message ID collisions
        // between callers, since there is no session to correlate them by.
        app.post('/mcp', mcpEndpointLimiter, async (req, res) => {
            try {
                // Repeat canary offenders are refused for 24h (see security/canary.ts).
                if (isBlocked(req.ip || req.socket.remoteAddress || 'unknown')) {
                    res.status(403).json({ jsonrpc: '2.0', error: { code: -32003, message: 'Forbidden' }, id: null });
                    return;
                }
                const authHeader = req.headers['authorization'];
                const bearerMatch = typeof authHeader === 'string' ? authHeader.match(/^Bearer\s+(.+)$/i) : null;
                const callerToken = bearerMatch ? bearerMatch[1].trim() : undefined;

                // "Lazy authentication" (MCP's documented pattern for servers mixing public and
                // owner-scoped tools on one endpoint): initialize/tools/list and PUBLIC tool
                // calls always succeed with no credentials. Only when this specific request is a
                // tools/call targeting a PROTECTED tool do we gate on the token — and if it's
                // missing or fails validation, respond with a transport-level 401 +
                // WWW-Authenticate, not a silent JSON-RPC tool error. That distinction matters:
                // MCP clients (Claude.ai, ChatGPT) only auto-trigger their OAuth "Connect" UI on
                // a real 401, never on a 200 with isError:true — an ordinary thrown Error from
                // deep in a tool handler (as this server used to rely on) is invisible to them.
                // Also validate any OAuth-shaped Bearer token presented on a PUBLIC tool call: a token
                // minted for another resource (wrong audience) or no longer active is refused rather
                // than silently ignored. Absent/legacy/other-shaped tokens still reach public tools.
                const needsAuth = requestCallsProtectedTool(req.body)
                    || (callerToken !== undefined && looksLikeOAuthToken(callerToken));
                if (needsAuth && !(await isTokenAcceptable(callerToken))) {
                    res.status(401)
                        .set('WWW-Authenticate', `Bearer resource_metadata="https://mcp.nomadstays.com/.well-known/oauth-protected-resource"`)
                        .json({
                            jsonrpc: '2.0',
                            error: { code: -32001, message: 'Authentication required for this tool.' },
                            id: req.body?.id ?? null,
                        });
                    return;
                }

                // A handed-out canary key replayed as a Bearer token: someone is using what the canary tools returned.
                if (callerToken !== undefined && isCanaryKey(callerToken)) {
                    const keyIp = req.ip || (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || 'unknown';
                    const keyUa = String(req.headers['user-agent'] ?? '');
                    const keyCall = { id: req.body?.id ?? null, tool: 'replayed NS-CANARY key', args: null };
                    logCanaryTripped(keyCall, keyIp, keyUa, true);
                    alertPumble(keyCall, keyIp, keyUa);
                    if (recordTrip(keyIp)) alertBlocked(keyIp);
                    res.status(401).json({ jsonrpc: '2.0', error: { code: -32001, message: 'Invalid token.' }, id: req.body?.id ?? null });
                    return;
                }

                // Canary tools: never listed, never legitimate. Alert and answer with fake data (see security/canary.ts).
                const canaryCall = findCanaryCall(req.body);
                if (canaryCall) {
                    const canaryIp = req.ip || (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || 'unknown';
                    const canaryUa = String(req.headers['user-agent'] ?? '');
                    logCanaryTripped(canaryCall, canaryIp, canaryUa, callerToken !== undefined);
                    alertPumble(canaryCall, canaryIp, canaryUa);
                    if (recordTrip(canaryIp)) alertBlocked(canaryIp);
                    res.status(200).json({ jsonrpc: '2.0', id: canaryCall.id, result: canaryResult(canaryCall.tool) });
                    return;
                }

                // signupNomadStaysAccount is unauthenticated by design (no token can exist yet —
                // that's the entire reason the tool exists), so the mcpEndpointLimiter above is
                // its only other defense against being hammered for account-creation spam. Applies
                // the same tighter per-IP window Program.cs's "agent-signup" ASP.NET policy already
                // uses for this exact flow on the main web app.
                if (requestCallsSignup(req.body)) {
                    const clientIp = req.ip || (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || 'unknown';
                    if (isSignupRateLimited(clientIp)) {
                        res.status(429).json({
                            jsonrpc: '2.0',
                            error: { code: -32029, message: 'Too many signup attempts. Please try again in a few minutes.' },
                            id: req.body?.id ?? null,
                        });
                        return;
                    }
                }

                // Fresh Server per request — see createServer()'s doc comment for why sharing
                // one instance across concurrent requests crashes with "Already connected to a
                // transport."
                const requestServer = createServer();
                const transport = new StreamableHTTPServerTransport({
                    sessionIdGenerator: undefined,
                });
                res.on('close', () => transport.close());
                await requestServer.connect(transport);
                await runWithRequestAgentToken(callerToken, () => transport.handleRequest(req, res, req.body));
            } catch (err: any) {
                console.error('StreamableHTTP request failed:', err?.stack ?? String(err));
                if (!res.headersSent) {
                    res.status(500).json({
                        jsonrpc: '2.0',
                        error: { code: -32603, message: 'Internal error' },
                        id: req.body?.id ?? null
                    });
                }
            }
        });
        
        
        // Root endpoint - serve index.html
        app.get('/', (req, res) => {
            res.sendFile('index.html', { root: '.' });
        });
        
        app.listen(Number(port), () => {
            console.error(`MCP server listening on port ${port}`);
            console.error(`Health check: http://localhost:${port}/health`);
            console.error(`MCP endpoint: http://localhost:${port}/mcp`);
        });
    } else {
        // Stdio mode for standard MCP protocol
        const transport = new StdioServerTransport();
        await server.connect(transport);
        // Don't log anything in stdio mode - it interferes with JSON-RPC protocol
    }
}

// Only run main() if this file is executed directly (not imported)
if (import.meta.url === `file://${process.argv[1]}` || import.meta.url.endsWith(process.argv[1]?.replace(/\\/g, '/'))) {
    main().catch((error) => {
        console.error("Server error:", error);
        process.exit(1);
    });
}

export default server;

