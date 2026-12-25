'use strict';

// Vercel serves this exported Node HTTP server as the catch-all /api/* function.
// Keeping the existing server instance preserves the app's REST and WebSocket handlers.
module.exports = require('../server').server;
