"use strict";

// E3-D Batch 2: dependency-injected handlers for simple read-only routes.
// They keep the exact status codes, payload shape and error wording of the
// original inline branches in local-api.js; no additional shared state.

function handleMachineId({ res, qp, json, getOrCreateMachineId, getSystemDeviceName }) {
  json(res, {
    machineId: getOrCreateMachineId(qp),
    deviceName: getSystemDeviceName(),
  });
  return true;
}

async function handleProviderStatus({ req, res, provider, label, json, fetchProviderServiceStatus }) {
  const method = String(req.method || "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    json(res, { error: "Method Not Allowed" }, 405);
    return true;
  }
  try {
    const reading = await fetchProviderServiceStatus(provider);
    if (!reading) {
      json(res, { error: `${label} status unavailable` }, 502);
      return true;
    }
    json(res, {
      page: { updated_at: reading.updated_at },
      status: { indicator: reading.indicator, description: reading.description || "" },
    });
  } catch (error) {
    json(res, { error: `${label} status probe error: ${error?.message || error}` }, 502);
  }
  return true;
}

module.exports = {
  handleMachineId,
  handleProviderStatus,
};
