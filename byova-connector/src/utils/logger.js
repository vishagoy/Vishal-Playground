'use strict';

const winston = require('winston');
const { config } = require('../config/config');

const { combine, timestamp, printf, colorize, errors } = winston.format;

const logFormat = printf(({ level, message, timestamp: ts, callId, stack, ...meta }) => {
  const callInfo = callId ? ` [callId=${callId}]` : '';
  const metaStr = Object.keys(meta).length ? ` ${JSON.stringify(meta)}` : '';
  const stackStr = stack ? `\n${stack}` : '';
  return `${ts} ${level}${callInfo}: ${message}${metaStr}${stackStr}`;
});

const transports = [
  new winston.transports.Console({
    format: config.logging.prettyPrint
      ? combine(colorize(), timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }), errors({ stack: true }), logFormat)
      : combine(timestamp(), errors({ stack: true }), winston.format.json()),
  }),
];

const logger = winston.createLogger({
  level: config.logging.level,
  transports,
});

/**
 * Returns a child logger pre-bound with a callId for call-scoped logging.
 * @param {string} callId
 * @returns {winston.Logger}
 */
logger.forCall = (callId) => logger.child({ callId });

module.exports = logger;
