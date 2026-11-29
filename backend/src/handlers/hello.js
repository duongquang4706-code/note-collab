"use strict";

/**
 * Handler cho GET /hello.
 *
 * M0 chi de kiem tra duong di: Browser -> API Gateway -> Lambda -> JSON.
 * Khong co database, khong co auth. M1 se thay bang CRUD that.
 */
exports.handler = async (event) => {
  const requestId = event.requestContext?.requestId ?? "local";

  return {
    statusCode: 200,
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({
      message: "NoteCollab API dang chay",
      stage: process.env.STAGE ?? "unknown",
      region: process.env.AWS_REGION ?? "unknown",
      requestId,
      node: process.version,
      timestamp: new Date().toISOString(),
    }),
  };
};
