// SPDX-FileCopyrightText: 2024-2026 Temps Contributors
// SPDX-License-Identifier: MIT OR Apache-2.0
import type { TempsClient } from "@temps-sdk/plugin";
import type { HostEventAccess } from "./types";
/** Reads the plugin's live grants; the answer is validated at this boundary. */
export async function eventAccess(
  client: TempsClient,
): Promise<HostEventAccess> {
  const result: unknown = await client.getHostCapabilities();
  if (
    !result ||
    typeof result !== "object" ||
    !("permissions" in result) ||
    !Array.isArray(result.permissions)
  )
    throw new Error("Host does not expose plugin permission discovery.");
  const configured = result.permissions.includes("events_read");
  return {
    configured,
    reason: configured
      ? null
      : "Grant Events read to Site Crawl in Settings → Plugins → Permissions to receive deployment events.",
    setupPath: "/settings/plugins",
  };
}
