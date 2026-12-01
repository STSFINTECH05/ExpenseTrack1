/**
 * STS FINTECH PRIVATE LIMITED
 * AI Provider Gateway Service
 *
 * Unified abstraction layer supporting:
 * 1. GroqCloud Hosted Free Plan ('groq', target: openai/gpt-oss-20b)
 * 2. Ollama Local Runtime ('ollama', target: gpt-oss:20b)
 *
 * Strict Security Architecture:
 * - HTTPS only for Groq (strict hostname: api.groq.com)
 * - Loopback only for Ollama (127.0.0.1, localhost)
 * - Zero cloud fallback: No silent transitions to third-party providers
 * - Fail-closed error handling and zero raw SQL access for the LLM
 */

const http = require('http');
const { executeFinancialTool, FINANCIAL_TOOL_DEFINITIONS } = require('./financialTools.service');
const {
  assertGroqUrl,
  getGroqConfig,
  checkGroqHealth,
  executeGroqChatInference,
  minimizeFinancialToolResult,
  DEFAULT_GROQ_BASE_URL,
  DEFAULT_GROQ_MODEL,
} = require('./groqProvider.service');

// Default configurations
const DEFAULT_OLLAMA_BASE_URL = 'http://127.0.0.1:11434';
const DEFAULT_OLLAMA_MODEL = 'gpt-oss:20b';
const DEFAULT_OLLAMA_TIMEOUT_MS = 45000;
const MAX_TOOL_ROUNDS = 4;
const ALLOWED_PROVIDERS = ['groq', 'ollama'];

/**
 * Validates that local Ollama URL uses http/https and targets a loopback address only (SSRF defense)
 */
function assertLocalUrl(baseUrl) {
  if (!baseUrl || typeof baseUrl !== 'string') {
    throw new Error('Security Violation: OLLAMA_BASE_URL must be a non-empty string.');
  }

  let parsed;
  try {
    parsed = new URL(baseUrl.trim());
  } catch (err) {
    throw new Error(`Invalid OLLAMA_BASE_URL: ${err.message}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Security Violation: OLLAMA_BASE_URL must use http: or https: protocol. Got: ${parsed.protocol}`
    );
  }

  const hostname = parsed.hostname.toLowerCase();
  const isLocal =
    hostname === '127.0.0.1' ||
    hostname === 'localhost' ||
    hostname === '::1' ||
    hostname === '[::1]';

  if (!isLocal) {
    throw new Error(
      `Security Violation: OLLAMA_BASE_URL must point to a local loopback address (127.0.0.1 or localhost). Got: ${hostname}`
    );
  }

  return true;
}

/**
 * Retrieves dedicated Ollama configuration independent of Groq's AI_MODEL
 *
 * @param {object} [options]
 * @param {boolean} [options.isPrimary=false] - Whether Ollama is the primary AI_PROVIDER
 */
function getOllamaConfig({ isPrimary = false } = {}) {
  const rawBaseUrl = (process.env.OLLAMA_BASE_URL || DEFAULT_OLLAMA_BASE_URL).trim();
  assertLocalUrl(rawBaseUrl);

  const explicitOllamaModel = (process.env.OLLAMA_MODEL || '').trim();
  const model = explicitOllamaModel
    ? explicitOllamaModel
    : isPrimary
      ? ((process.env.AI_MODEL || '').trim() || DEFAULT_OLLAMA_MODEL)
      : DEFAULT_OLLAMA_MODEL;

  const noCloud = process.env.OLLAMA_NO_CLOUD === '1' || process.env.OLLAMA_NO_CLOUD === 'true';

  return {
    provider: 'ollama',
    model,
    baseUrl: rawBaseUrl.replace(/\/+$/, ''),
    noCloud,
  };
}

/**
 * Validates and retrieves current AI provider configuration
 */
function getConfig() {
  const rawProvider = (process.env.AI_PROVIDER || 'groq').trim().toLowerCase();

  if (!ALLOWED_PROVIDERS.includes(rawProvider)) {
    throw new Error(
      `Security Violation: Unsupported AI provider '${rawProvider}'. Allowed providers: ${ALLOWED_PROVIDERS.join(', ')}.`
    );
  }

  if (rawProvider === 'groq') {
    const groqCfg = getGroqConfig();
    return {
      provider: 'groq',
      model: groqCfg.model,
      baseUrl: groqCfg.baseUrl,
      hasApiKey: groqCfg.hasApiKey,
    };
  }

  return getOllamaConfig({ isPrimary: true });
}

/**
 * Health check for local Ollama server and model availability
 */
async function checkLocalAiHealth({ isPrimary = null } = {}) {
  let ollamaConfig;
  try {
    const resolvedPrimary =
      isPrimary !== null
        ? isPrimary
        : (process.env.AI_PROVIDER || 'groq').trim().toLowerCase() === 'ollama';
    ollamaConfig = getOllamaConfig({ isPrimary: resolvedPrimary });
  } catch (err) {
    return {
      available: false,
      provider: 'ollama',
      error: 'LOCAL_AI_UNAVAILABLE',
      message: err.message,
    };
  }

  try {
    assertLocalUrl(ollamaConfig.baseUrl);

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2000);

    const res = await fetch(`${ollamaConfig.baseUrl}/api/tags`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    clearTimeout(timeout);

    if (!res.ok) {
      return {
        available: false,
        provider: 'ollama',
        model: ollamaConfig.model,
        error: 'LOCAL_AI_UNAVAILABLE',
        message: `Local Ollama runtime responded with status ${res.status}.`,
      };
    }

    const data = await res.json();
    const models = (data.models || []).map((m) => m.name || m.model || '');

    const isModelInstalled = models.some(
      (m) => m.toLowerCase().includes(ollamaConfig.model.toLowerCase())
    );

    if (!isModelInstalled) {
      return {
        available: false,
        provider: 'ollama',
        model: ollamaConfig.model,
        error: 'MODEL_NOT_INSTALLED',
        message: `Model '${ollamaConfig.model}' is not installed in local Ollama repository.`,
        instructions: `Run 'ollama pull ${ollamaConfig.model}' in terminal to install.`,
        installedModels: models,
      };
    }

    return {
      available: true,
      provider: 'ollama',
      model: ollamaConfig.model,
      baseUrl: ollamaConfig.baseUrl,
      installedModels: models,
      message: `Local Ollama service online with model '${ollamaConfig.model}'.`,
    };
  } catch (err) {
    const isAbort = err.name === 'AbortError';
    return {
      available: false,
      provider: 'ollama',
      model: ollamaConfig.model,
      error: 'LOCAL_AI_UNAVAILABLE',
      message: isAbort
        ? 'Connection to local Ollama runtime timed out (http://127.0.0.1:11434).'
        : `Local Ollama runtime is not reachable at ${ollamaConfig.baseUrl}: ${err.message}`,
      instructions: 'Ensure Ollama is installed and running locally on port 11434.',
    };
  }
}

/**
 * Unified health check for the active configured AI provider (Groq or Ollama),
 * including non-blocking local Ollama fallback readiness when Groq is primary.
 */
async function checkAiHealth() {
  const config = getConfig();
  if (config.provider === 'groq') {
    const [groqHealth, localFallback] = await Promise.all([
      checkGroqHealth(),
      checkLocalAiHealth({ isPrimary: false }).catch((err) => ({
        available: false,
        provider: 'ollama',
        error: 'LOCAL_AI_UNAVAILABLE',
        message: err.message,
      })),
    ]);

    return {
      ...groqHealth,
      fallback: {
        provider: 'ollama',
        available: Boolean(localFallback.available),
        model: localFallback.model || DEFAULT_OLLAMA_MODEL,
        error: localFallback.available ? undefined : localFallback.error,
      },
    };
  }
  return await checkLocalAiHealth({ isPrimary: true });
}

/**
 * Send a native chat request to Ollama API (/api/chat) with bounded timeout and optional tools
 */
async function sendOllamaChatRequest({
  baseUrl,
  model,
  messages,
  tools = null,
  options = {},
  timeoutMs = DEFAULT_OLLAMA_TIMEOUT_MS,
}) {
  assertLocalUrl(baseUrl);

  const payload = {
    model,
    messages,
    stream: false,
    options: {
      temperature: 0.2,
      ...options,
    },
  };

  if (tools && Array.isArray(tools) && tools.length > 0) {
    payload.tools = tools;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const err = new Error(
        `Ollama chat request failed (HTTP ${res.status}): ${errText || res.statusText}`
      );
      err.status = res.status;
      err.responseBody = errText;
      throw err;
    }

    return await res.json();
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Detects if a message is requesting a transaction mutation (create/update/delete)
 * so non-tool fallback never hallucinates or simulates ledger writes.
 */
function isTransactionMutationPrompt(messages) {
  const lastUserMsg = [...(messages || [])]
    .reverse()
    .find((m) => m && m.role === 'user');
  const text = (lastUserMsg?.content || '').toLowerCase();
  if (!text) return false;
  return /\b(add|record|log|create|insert|update|edit|modify|change|delete|remove)\b/.test(text);
}

/**
 * Executes bounded inference via local Ollama runtime with data minimization,
 * timeout protection, and read-only grounded fallback if the local model lacks tool support.
 */
async function executeOllamaChatInference({
  userId,
  messages,
  isPrimary = false,
  _testAdapters = null,
}) {
  const healthCheckFn = _testAdapters?.checkLocalAiHealth || checkLocalAiHealth;
  const sendRequestFn = _testAdapters?.sendOllamaChatRequest || sendOllamaChatRequest;
  const toolExecFn = _testAdapters?.executeFinancialTool || executeFinancialTool;

  let ollamaConfig;
  try {
    ollamaConfig = getOllamaConfig({ isPrimary });
  } catch (err) {
    return {
      success: false,
      error: 'LOCAL_AI_UNAVAILABLE',
      message: 'The local AI assistant is currently unavailable. Please try again later.',
      diagnostic: err.message,
    };
  }

  const health = await healthCheckFn({ isPrimary });
  if (!health.available) {
    console.warn(`[STS FINTECH AI Provider] Local AI offline: ${health.error} - ${health.message}`);
    return {
      success: false,
      error: health.error || 'LOCAL_AI_UNAVAILABLE',
      message: 'The local AI assistant is currently unavailable. Please try again later.',
      diagnostic: health.message,
    };
  }

  const activeMessages = [...messages];
  let capturedFinancialData = null;
  let capturedInsights = [];
  let capturedActionProposal = null;
  let round = 0;
  let finalAnswer = '';

  try {
    while (round < MAX_TOOL_ROUNDS) {
      round++;

      let responseData;
      try {
        responseData = await sendRequestFn({
          baseUrl: ollamaConfig.baseUrl,
          model: ollamaConfig.model,
          messages: activeMessages,
          tools: FINANCIAL_TOOL_DEFINITIONS,
        });
      } catch (reqErr) {
        const isToolsUnsupported =
          reqErr.status === 400 &&
          /tool|function/i.test(`${reqErr.message || ''} ${reqErr.responseBody || ''}`);

        if (isToolsUnsupported && round === 1) {
          if (isTransactionMutationPrompt(messages)) {
            return {
              success: false,
              error: 'MODEL_TOOLS_UNSUPPORTED',
              message:
                'The local fallback model does not support tool-assisted transaction proposals.',
              diagnostic: reqErr.message,
            };
          }

          // Strict read-only grounded fallback: fetch minimized overview from Postgres
          // and run one non-tool completion so the model never invents numbers.
          const rawOverview = await toolExecFn(userId, 'getFinancialOverview', { period: '30d' });
          const minimizedOverview = minimizeFinancialToolResult('getFinancialOverview', rawOverview);
          capturedFinancialData = rawOverview;
          if (rawOverview?.insights) {
            capturedInsights = rawOverview.insights;
          }

          const groundedMessages = [
            ...messages,
            {
              role: 'system',
              content:
                `READ-ONLY GROUNDED FALLBACK MODE (tools unavailable on local model). ` +
                `Use ONLY the following verified 30-day ledger summary JSON in INR; do NOT invent figures ` +
                `and do NOT propose or execute any database modifications:\n${JSON.stringify(minimizedOverview)}`,
            },
          ];

          const fallbackResponse = await sendRequestFn({
            baseUrl: ollamaConfig.baseUrl,
            model: ollamaConfig.model,
            messages: groundedMessages,
            tools: null,
          });

          finalAnswer =
            fallbackResponse?.message?.content ||
            'I have reviewed your verified 30-day financial summary.';

          return {
            success: true,
            answer: finalAnswer,
            financialData: capturedFinancialData,
            insights: capturedInsights,
            actionProposal: null,
            provider: 'ollama',
            model: ollamaConfig.model,
            toolsSupported: false,
          };
        }

        throw reqErr;
      }

      const responseMessage = responseData?.message || {};
      const toolCalls = responseMessage.tool_calls;

      if (!toolCalls || !Array.isArray(toolCalls) || toolCalls.length === 0) {
        finalAnswer = responseMessage.content || 'I have reviewed your financial ledgers.';
        break;
      }

      activeMessages.push(responseMessage);

      for (const call of toolCalls) {
        const functionName = call.function?.name;
        let functionArgs = {};
        try {
          functionArgs =
            typeof call.function?.arguments === 'string'
              ? JSON.parse(call.function.arguments || '{}')
              : call.function?.arguments || {};
        } catch (parseErr) {
          console.warn(
            '[STS FINTECH AI Provider] Malformed tool arguments JSON from Ollama:',
            parseErr.message
          );
          functionArgs = {};
        }

        let rawToolResult;
        const startTime = Date.now();
        try {
          rawToolResult = await toolExecFn(userId, functionName, functionArgs);
          if (!capturedFinancialData) {
            capturedFinancialData = rawToolResult;
          }
          if (rawToolResult?.insights) {
            capturedInsights = rawToolResult.insights;
          }
          if (rawToolResult?.actionProposal || rawToolResult?.intent) {
            capturedActionProposal = rawToolResult.actionProposal || rawToolResult;
          }
          console.log(
            `[STS FINTECH AI Provider] Executed tool '${functionName}' via Ollama in ${Date.now() - startTime}ms.`
          );
        } catch (err) {
          console.error(
            `[STS FINTECH AI Provider] Error executing tool '${functionName}':`,
            err.message
          );
          rawToolResult = { error: err.message };
        }

        const minimizedResult = minimizeFinancialToolResult(functionName, rawToolResult);

        activeMessages.push({
          role: 'tool',
          content: JSON.stringify(minimizedResult),
        });
      }
    }

    if (!finalAnswer && round >= MAX_TOOL_ROUNDS) {
      finalAnswer = 'Financial analysis completed across your active ledger records.';
    }

    return {
      success: true,
      answer: finalAnswer,
      financialData: capturedFinancialData,
      insights: capturedInsights,
      actionProposal: capturedActionProposal,
      provider: 'ollama',
      model: ollamaConfig.model,
      toolsSupported: true,
    };
  } catch (err) {
    const isAbort = err.name === 'AbortError' || err.code === 'ETIMEDOUT';
    console.error('[STS FINTECH AI Provider] Ollama inference error:', err.message);
    return {
      success: false,
      error: 'LOCAL_AI_UNAVAILABLE',
      message: 'The local AI assistant is currently unavailable. Please try again later.',
      diagnostic: isAbort ? 'Local Ollama inference timed out.' : err.message,
    };
  }
}

/**
 * Execute conversation using the active configured AI provider.
 * Implements controlled single-hop fallback from Groq to local Ollama strictly on
 * Groq 429 (AI_RATE_LIMIT_REACHED) or transient 503 (GROQ_UNAVAILABLE) errors.
 *
 * @param {object} params
 * @param {number} params.userId - Authenticated user integer ID
 * @param {Array<object>} params.messages - Conversational history formatted for LLM
 * @param {Function} [params.mockAdapter] - Optional mock adapter for hermetic unit testing
 * @param {object} [params._testAdapters] - Optional internal test hooks for provider/fallback unit testing
 */
async function executeChatInference({ userId, messages, mockAdapter = null, _testAdapters = null }) {
  if (mockAdapter) {
    const mockRes = await mockAdapter({ userId, messages, executeFinancialTool });
    return {
      success: mockRes.success !== false,
      ...mockRes,
    };
  }

  const config = getConfig();

  // Route 1: GroqCloud Hosted Free Plan Provider (with single-hop local Ollama fallback on 429/503)
  if (config.provider === 'groq') {
    const groqRunner = _testAdapters?.executeGroqChatInference || executeGroqChatInference;
    const groqResult = await groqRunner({ userId, messages });

    if (groqResult.success) {
      return {
        ...groqResult,
        provider: groqResult.provider || 'groq',
        model: groqResult.model || config.model,
        fallbackUsed: false,
      };
    }

    const isFallbackEligible =
      groqResult.error === 'AI_RATE_LIMIT_REACHED' ||
      groqResult.error === 'GROQ_UNAVAILABLE';

    if (!isFallbackEligible) {
      return {
        ...groqResult,
        fallbackUsed: false,
      };
    }

    const fallbackReason =
      groqResult.error === 'AI_RATE_LIMIT_REACHED' ? 'GROQ_RATE_LIMIT' : 'GROQ_UNAVAILABLE';

    console.warn(
      `[STS FINTECH AI Provider] Groq returned ${groqResult.error}; attempting single-hop local Ollama fallback.`
    );

    const ollamaResult = await executeOllamaChatInference({
      userId,
      messages,
      isPrimary: false,
      _testAdapters,
    });

    if (ollamaResult.success) {
      return {
        ...ollamaResult,
        provider: 'ollama',
        fallbackUsed: true,
        fallbackReason,
      };
    }

    return {
      success: false,
      error: groqResult.error,
      message: groqResult.message,
      fallbackAttempted: true,
      fallbackReason,
      fallbackError: ollamaResult.error || 'LOCAL_AI_UNAVAILABLE',
      diagnostic: ollamaResult.diagnostic || ollamaResult.message || null,
    };
  }

  // Route 2: Ollama Local Runtime Provider
  if (config.provider === 'ollama') {
    const ollamaResult = await executeOllamaChatInference({
      userId,
      messages,
      isPrimary: true,
      _testAdapters,
    });
    return {
      ...ollamaResult,
      fallbackUsed: false,
    };
  }

  // Reject all other unapproved providers (strict fail-closed)
  return {
    success: false,
    error: 'AI_PROVIDER_UNAVAILABLE',
    message: `Unsupported or unauthorized AI provider: ${config.provider}`,
  };
}

module.exports = {
  getConfig,
  getOllamaConfig,
  assertLocalUrl,
  assertGroqUrl,
  checkAiHealth,
  checkLocalAiHealth,
  sendOllamaChatRequest,
  executeOllamaChatInference,
  executeChatInference,
  DEFAULT_OLLAMA_BASE_URL,
  DEFAULT_OLLAMA_MODEL,
  DEFAULT_MODEL: DEFAULT_GROQ_MODEL,
  ALLOWED_PROVIDERS,
};
