'use strict';

// Handle /api/auth/signup and /api/auth/login as Vercel function routes.
const { server } = require('../../server');

module.exports = function handler(req, res) {
  server.emit('request', req, res);
};
