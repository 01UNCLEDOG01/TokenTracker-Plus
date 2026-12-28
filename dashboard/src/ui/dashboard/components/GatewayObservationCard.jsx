import React, { useCallback, useEffect, useState } from "react";
import { Card } from "../../components";
import { copy, getCopyLocale } from "../../../lib/copy";
import { getGatewayObservations } from "../../../lib/api";
import { useLatestRequestGuard } from "../../../hooks/use-latest-request-guard";

const names = { agent2api: "Agent2API", magpie: "Magpie" };

export function GatewayObservationCard({ from, to, timeZone, tzOffsetMinutes, refreshKey }) {
  const queryKey = JSON.stringify([from, to, timeZone, tzOffsetMinutes]);
  const beginRequest = useLatestRequestGuard([queryKey]);
  const [result, setResult] = useState(null);
  const refresh = useCallback(async () => {
    const current = beginRequest();
    try {
      const data = await getGatewayObservations({ from, to, timeZone, tzOffsetMinutes });
      if (current()) setResult((previous) => ({
        queryKey,
        data: data?.available === true ? data : previous?.queryKey === queryKey ? previous.data : null,
        error: data?.available !== true,
      }));
    } catch {
      if (current()) setResult((previous) => ({
        queryKey, data: previous?.queryKey === queryKey ? previous.data : null, error: true,
      }));
    }
  }, [beginRequest, queryKey, from, to, timeZone, tzOffsetMinutes]);
  useEffect(() => { refresh(); }, [refresh, refreshKey]);
  const current = result?.queryKey === queryKey ? result : null;
  const gateways = current?.data?.included_in_totals === false ? current.data.gateways : null;
  return (
    <Card className="mt-3 p-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-semibold">{copy("gateway_observations.title")}</h3>
        <button type="button" className="text-sm underline" onClick={refresh}>{copy("gateway_observations.refresh")}</button>
      </div>
      <p className="mt-2 text-xs opacity-75">{copy("gateway_observations.explanation")}</p>
      {!current ? <p className="mt-2 text-sm">{copy("gateway_observations.loading")}</p> : null}
      {current?.error ? <p className="mt-2 text-sm">{copy("gateway_observations.unavailable")}</p> : null}
      {current?.data?.included_in_totals === false && current.data.legacy_claude_repair_deferred
        ? <p className="mt-2 text-sm">{copy("gateway_observations.legacy_repair_deferred")}</p> : null}
      {current?.data?.included_in_totals === false && Boolean(current.data.claude_output_only?.requests)
        ? <p className="mt-2 text-sm">{copy("gateway_observations.claude_output_only", {
          tokens: Number(current.data.claude_output_only.output_tokens).toLocaleString(getCopyLocale()),
        })}</p> : null}
      {current?.data?.included_in_totals === false && Boolean(current.data.claude_unattributed_output?.requests)
        ? <p className="mt-2 text-sm">{copy("gateway_observations.claude_unattributed_output", {
          tokens: Number(current.data.claude_unattributed_output.output_tokens).toLocaleString(getCopyLocale()),
        })}</p> : null}
      {Array.isArray(gateways) ? gateways.filter((row) => names[row.gateway]).map((row) => (
        <section key={row.gateway} className="mt-3 border-t pt-3">
          <h4 className="text-sm font-medium">{names[row.gateway]}</h4>
          {row.legacy_session_status === "unverified" ? <p className="text-xs">{copy("gateway_observations.legacy_sessions_unverified")}</p> : null}
          {row.status === "not_observed" ? <p className="text-xs opacity-75">{copy("gateway_observations.unknown")}</p> : (
            <>
              <p className="text-xs opacity-75">{copy("gateway_observations.as_of", { time: row.observed_at ? new Date(row.observed_at).toLocaleString() : "?" })}</p>
              {row.segments.map((segment, index) => (
                <div key={index} className="mt-1">
                  {row.segments.length !== 1 ? <p className="text-xs opacity-75">{copy("gateway_observations.segment", { number: index + 1 })}</p> : null}
                  {segment.overlap_unknown ? <p className="text-xs">{copy("gateway_observations.overlap")}</p> : null}
                  {segment.reasons.length ? segment.reasons.map((reason) => (
                    <div key={reason.reason} className="flex flex-wrap items-baseline justify-between gap-1 text-sm">
                      <span>{reason.reason === "unknown_client" ? copy("gateway_observations.unknown_client")
                        : reason.reason === "client_not_scanned" ? copy("gateway_observations.client_not_scanned")
                        : reason.reason === "tracked_client_unverified" ? copy("gateway_observations.tracked_client_unverified")
                        : copy("gateway_observations.unknown")}</span>
                      <span className="tabular-nums">{copy("wrapped.tokens", { count: Number(reason.observed_tokens).toLocaleString(getCopyLocale()) })}</span>
                    </div>
                  )) : <p className="text-xs opacity-75">{copy("gateway_observations.no_rows")}</p>}
                  {Boolean(segment.invalid_records) ? <p className="text-xs">{copy("gateway_observations.invalid_records")}</p> : null}
                </div>
              ))}
            </>
          )}
        </section>
      )) : null}
    </Card>
  );
}
