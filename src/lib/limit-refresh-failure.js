"use strict";

class InvalidLimitResponse extends Error {}

function classifyLimitRefreshFailure(error) {
  if (error instanceof InvalidLimitResponse) return "invalid_response";
  if (error?.name === "TimeoutError") return "request_timeout";
  return "request_failed";
}

module.exports = { InvalidLimitResponse, classifyLimitRefreshFailure };
