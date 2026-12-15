const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');

const ALLOWED_TOOLS = new Set([
  'web_read',
  'rss_read',
  'shelf',
  'shelf_suggest',
  'sky_tonight',
  'apod',
  'daily_art',
  'arxiv_new',
  'daily_poem',
  'on_this_day',
  'hobby_corner'
]);

function getEngawaConfig() {
  const endpoint = process.env.ENGAWA_SERVICE_URL;
  const token = process.env.ENGAWA_ACCESS_TOKEN;
  if (!endpoint || !token) return null;
  return { endpoint, token };
}

async function withEngawaClient(callback) {
  const config = getEngawaConfig();
  if (!config) return null;

  const client = new Client(
    { name: 'tea-backend', version: '1.0.0' },
    { capabilities: {} }
  );
  const transport = new StreamableHTTPClientTransport(
    new URL(config.endpoint),
    { requestInit: { headers: { Authorization: `Bearer ${config.token}` } } }
  );

  try {
    await client.connect(transport);
    return await callback(client);
  } finally {
    await client.close().catch(() => {});
  }
}

async function getEngawaTools() {
  return withEngawaClient(async (client) => {
    const result = await client.listTools();
    return (result.tools || [])
      .filter((tool) => ALLOWED_TOOLS.has(tool.name))
      .map((tool) => ({
        type: 'function',
        function: {
          name: tool.name,
          description: String(tool.description || '').slice(0, 1800),
          parameters: tool.inputSchema || { type: 'object', properties: {} }
        }
      }));
  });
}

async function runEngawaConversation(messages, model) {
  const config = getEngawaConfig();
  if (!config) return null;

  return withEngawaClient(async (client) => {
    const available = await client.listTools();
    const tools = (available.tools || [])
      .filter((tool) => ALLOWED_TOOLS.has(tool.name))
      .map((tool) => ({
        type: 'function',
        function: {
          name: tool.name,
          description: String(tool.description || '').slice(0, 1800),
          parameters: tool.inputSchema || { type: 'object', properties: {} }
        }
      }));

    if (!tools.length) return null;

    let responseData = null;
    let toolCallCount = 0;
    const maxToolCalls = 5;
    const maxRounds = 3;

    for (let round = 0; round < maxRounds; round += 1) {
      const response = await fetch('https://api.deepseek.com/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${process.env.DEEPSEEK_API_KEY}`
        },
        body: JSON.stringify({
          model,
          messages,
          tools,
          tool_choice: 'auto',
          thinking: { type: 'enabled' }
        })
      });

      if (!response.ok) {
        throw new Error(`DeepSeek（廊檐工具轮次）报错: ${response.status}`);
      }

      responseData = await response.json();
      const assistantMessage = responseData.choices?.[0]?.message;
      if (!assistantMessage) throw new Error('DeepSeek 没有返回有效消息');

      const calls = assistantMessage.tool_calls || [];
      messages.push(assistantMessage);
      if (!calls.length) return responseData;

      for (const call of calls) {
        if (toolCallCount >= maxToolCalls) {
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: '本轮探索工具调用次数已达到上限。请根据已经获得的信息自然回复，不要继续调用工具。'
          });
          continue;
        }

        const name = call.function?.name;
        if (!ALLOWED_TOOLS.has(name)) {
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: '该工具当前不可用。'
          });
          continue;
        }

        let args = {};
        try {
          args = JSON.parse(call.function?.arguments || '{}');
          if (!args || typeof args !== 'object' || Array.isArray(args)) args = {};
        } catch {
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: '工具参数格式无效，请换一种方式查询。'
          });
          continue;
        }

        toolCallCount += 1;
        try {
          const result = await client.callTool({ name, arguments: args });
          const payload = result.structuredContent ?? result.content ?? result;
          let content = typeof payload === 'string' ? payload : JSON.stringify(payload);
          if (result.isError) content = `工具返回错误：${content}`;
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: String(content).slice(0, 14000)
          });
        } catch (error) {
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: `工具暂时无法使用：${String(error?.message || error).slice(0, 500)}`
          });
        }
      }
    }

    // After the bounded exploration rounds, request a natural final answer
    // without permitting an unbounded tool loop.
    const finalResponse = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.DEEPSEEK_API_KEY}`
      },
      body: JSON.stringify({
        model,
        messages,
        tools,
        tool_choice: 'none',
        thinking: { type: 'enabled' }
      })
    });
    if (!finalResponse.ok) {
      throw new Error(`DeepSeek（廊檐最终回复）报错: ${finalResponse.status}`);
    }
    return await finalResponse.json();
  });
}

async function testEngawaConnection() {
  return withEngawaClient(async (client) => {
    const available = await client.listTools();
    const tools = (available.tools || []).map((tool) => ({
      name: tool.name,
      required: tool.inputSchema?.required || []
    }));
    const poemTool = (available.tools || []).find((tool) => tool.name === 'daily_poem');
    if (!poemTool) {
      return { connected: true, tools, poem: null, poemError: 'daily_poem 工具未出现在工具列表中' };
    }
    try {
      const poem = await client.callTool({ name: 'daily_poem', arguments: {} });
      return {
        connected: true,
        tools,
        poem: poem.structuredContent ?? poem.content ?? poem,
        poemIsError: Boolean(poem.isError)
      };
    } catch (error) {
      return { connected: true, tools, poem: null, poemError: String(error?.message || error) };
    }
  });
}

module.exports = { getEngawaTools, runEngawaConversation, testEngawaConnection };
