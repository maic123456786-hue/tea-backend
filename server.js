const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const webpush = require('web-push');

const app = express();
const cors = require('cors');
app.use(cors());
app.use(express.json({ limit: '12mb' }));

function getBeijingTimeContext() {
  const now = new Date();
  const dateTime = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric', month: 'long', day: 'numeric', weekday: 'long',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).format(now);

  return `【当前现实时间】
中国北京时间：${dateTime}
请以这个时间为准理解今天、昨天、明天、早上、晚上等表达。
不要把系统运行环境的时区当成北京时间。
时间措辞必须服从每条消息附带的时间戳：只有相隔很短（通常几分钟）才能说“刚刚”；跨过北京时间 00:00 后，前一天的事情应称为“昨天/昨晚/前一天”，不能称为“刚刚”或“今天”。相隔数小时应使用“之前/几个小时前”等准确表达，不要把上下文相邻误认为时间紧挨着。
如果时间戳显示日期已经变化，必须优先尊重日期变化，不得用“刚刚”弱化已经过去的时间。
如果用户问当前时间，可以自然地直接回答；如果话题与时间无关，不必刻意提及时间。`;
}

function getMessageTimeContext(history) {
  return (history || []).map((message, index) => {
    const timestamp = new Date(message.created_at).getTime();
    const formatted = Number.isFinite(timestamp)
      ? new Intl.DateTimeFormat('zh-CN', {
          timeZone: 'Asia/Shanghai',
          year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'long',
          hour: '2-digit', minute: '2-digit', hour12: false,
        }).format(new Date(timestamp))
      : '时间未知';
    const speaker = message.role === 'user' ? '茶茶' : '当前窗口角色';
    return `第${index + 1}条（${speaker}）：${formatted}`;
  }).join('\\n');
}


const supabase = createClient(
  process.env.SUPABASEURL,
  process.env.SUPABASEKEY
);

const pushConfigured = Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
if (pushConfigured) {
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || 'https://tea-app-omega.vercel.app',
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
  );
}

async function sendWebPushToAll(payload) {
  if (!pushConfigured) {
    console.log('[push] skipped: VAPID keys are not configured');
    return { sent: 0, failed: 0 };
  }
  const { data: subscriptions, error } = await supabase
    .from('push_subscriptions')
    .select('endpoint, p256dh, auth');
  if (error) {
    console.error('[push] failed to load subscriptions:', error.message);
    return { sent: 0, failed: 1 };
  }

  let sent = 0;
  let failed = 0;
  await Promise.all((subscriptions || []).map(async (item) => {
    const subscription = {
      endpoint: item.endpoint,
      keys: { p256dh: item.p256dh, auth: item.auth }
    };
    try {
      await webpush.sendNotification(subscription, JSON.stringify(payload), { TTL: 3600 });
      sent += 1;
    } catch (pushError) {
      failed += 1;
      if (pushError.statusCode === 404 || pushError.statusCode === 410) {
        await supabase.from('push_subscriptions').delete().eq('endpoint', item.endpoint);
      } else {
        console.error('[push] delivery failed:', pushError.statusCode || 'unknown');
      }
    }
  }));
  return { sent, failed };
}


 // Avatar image normalization runs server-side so mobile browser decoder quirks
 // cannot block avatar selection.
 app.post('/avatar-image', async (req, res) => {
   try {
     const { imageData } = req.body || {};
     if (typeof imageData !== 'string' || !/^data:image\/(?:jpeg|png|webp|gif|avif);base64,/i.test(imageData)) {
       return res.status(400).json({ error: '图片数据格式无效' });
     }
     const base64 = imageData.slice(imageData.indexOf(',') + 1);
     const buffer = Buffer.from(base64, 'base64');
     if (!buffer.length || buffer.length > 8 * 1024 * 1024) {
       return res.status(413).json({ error: '原图不能超过 8MB，请先压缩后重试' });
     }
     // Detect HEIF/HEIC by the ISO-BMFF file signature, not the filename or MIME type.
     const isHeif = buffer.length >= 12 &&
       buffer.toString('ascii', 4, 8) === 'ftyp' &&
       /^(heic|heix|hevc|hevx|mif1|msf1)$/i.test(buffer.toString('ascii', 8, 12));
     let normalizedBuffer = buffer;
     if (isHeif) {
       const convertHeic = require('heic-convert');
       normalizedBuffer = Buffer.from(await convertHeic({
         buffer,
         format: 'JPEG',
         quality: 0.92
       }));
     }
     const sharp = require('sharp');
     const output = await sharp(normalizedBuffer, { failOn: 'none', limitInputPixels: 40000000 })
       .rotate()
       .resize({ width: 512, height: 512, fit: 'inside', withoutEnlargement: true })
       .webp({ quality: 82, effort: 4 })
       .toBuffer();
     return res.json({ imageUrl: 'data:image/webp;base64,' + output.toString('base64') });
   } catch (error) {
     console.error('头像图片处理失败:', error?.stack || error);
     return res.status(422).json({ error: '服务器也无法解析这张图片，请尝试重新保存原图' });
   }
 });

// 根路径
app.get('/', (req, res) => {
  res.send('服务正常，tea的家正在运行！');
});

// 记忆读取预算：旧摘要继续留在数据库中，只限制每次送入模型的上下文量
function buildMemoryContext(memories, maxChars = 10000, maxItems = 35) {
  const items = (memories || [])
    .filter(item => typeof item.summary === 'string' && item.summary.trim())
    .sort((a, b) => new Date(b.timestamp || 0) - new Date(a.timestamp || 0));

  const selected = [];
  let usedChars = 0;
  for (const item of items) {
    const summary = item.summary.trim();
    if (selected.length >= maxItems) break;
    if (usedChars + summary.length > maxChars) continue;
    selected.push(summary);
    usedChars += summary.length;
  }

  return selected.reverse().join('\\n');
}

// 防止同一会话在短时间内并发压缩同一批消息
const memoryCompressionLocks = new Set();

// 辅助函数：记忆压缩
async function compressMemory(sessionId) {
  if (memoryCompressionLocks.has(String(sessionId))) return;
  memoryCompressionLocks.add(String(sessionId));
  try {
    // 永远保留最新 20 条原始消息供后续聊天读取，只压缩它们之前的旧消息。
    // 先确定最新 20 条消息的时间边界，再从边界之前选择尚未归档的旧消息。
    const { data: newestMessages, error: newestReadError } = await supabase
      .from('messages')
      .select('created_at')
      .eq('session_id', sessionId)
      .order('created_at', { ascending: false })
      .limit(20);

    if (newestReadError) throw newestReadError;
    if (!newestMessages || newestMessages.length < 20) return;

    const keepFrom = newestMessages[newestMessages.length - 1].created_at;
    const { data: oldMessages, error: readError } = await supabase
      .from('messages')
      .select('id, role, content')
      .eq('session_id', sessionId)
      .eq('visible', true)
      .lt('created_at', keepFrom)
      .order('created_at', { ascending: true })
      .limit(20);

    if (readError) throw readError;
    if (!oldMessages || oldMessages.length < 20) return;

    // 压缩时也使用当前会话的角色名称，避免新角色的摘要被误标为张舟。
    const { data: memorySession, error: memorySessionError } = await supabase
      .from('sessions')
      .select('persona_name')
      .eq('id', sessionId)
      .maybeSingle();
    if (memorySessionError) throw memorySessionError;
    const assistantSpeaker = Number(sessionId) === 1
      ? '张舟'
      : (memorySession?.persona_name?.trim() || '当前窗口角色');

    const summaryResponse = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${process.env.DEEPSEEK_API_KEY}`
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [
          { role: 'system', content: `请只根据当前这个会话提供的消息，压缩成准确、可供该会话未来聊天使用的中文记忆摘要，控制在 800-1200 个汉字以内。绝对不要引入、猜测或混入其他窗口、其他角色或其他会话的信息。按每条消息的 role 区分说话人（user=tea，assistant=${assistantSpeaker}），结合消息自身视角解析人称、指代、动作发出者和承受者。优先保留稳定事实、用户明确偏好与纠正、人物关系和称呼方向、重要事件、已经做过的决定、未完成事项及其结果。区分事实、愿望、假设、玩笑和角色扮演；对角色扮演必须准确保留人物身份、年龄（明确成年、未成年或年龄不明）、虚构/现实属性、关系设定及上下文，不得把年龄不明擅自概括为成年，也不得把虚构设定写成现实事实。涉及未成年角色时，只记录必要的非露骨背景，不保留或扩写色情细节；不得把过去发生过的对话、用户偏好或记忆摘要写成未来生成内容的许可。不要把短暂闲聊、重复表达和无关细节写成长篇。如存在尚未结束且对后续对话确有帮助的日常场景，只简要记录必要的非露骨状态与待续事项；已经结束的临时动作不写成长期事实，不确定的姿势或接触状态标记为未确认。不能确定的内容标记为未确认，绝不能猜测、补全或颠倒。摘要中的角色身份必须以当前会话为准，不要把助手统一写成张舟。` },
          { role: 'user', content: oldMessages.map(m => `${m.role}: ${m.content}`).join('\\n') }
        ],
        temperature: 0.2,
        max_tokens: 1400
      })
    });

    if (!summaryResponse.ok) throw new Error(`记忆摘要模型报错: ${summaryResponse.status}`);
    const summaryData = await summaryResponse.json();
    const summary = summaryData.choices?.[0]?.message?.content?.trim();
    if (!summary) throw new Error('记忆摘要为空');

    // 必须确认摘要写入成功，才允许把对应原消息归档
    const { error: insertError } = await supabase.from('memories').insert({
      session_id: sessionId,
      summary
    });
    if (insertError) throw insertError;

    const ids = oldMessages.map(m => m.id);
    const { error: archiveError } = await supabase
      .from('messages')
      .update({ visible: false })
      .in('id', ids)
      .eq('session_id', sessionId);
    if (archiveError) throw archiveError;

    console.log('✅ 记忆压缩完成，压缩了', ids.length, '条消息');
  } catch (e) {
    console.log('压缩出错:', e.message);
  } finally {
    memoryCompressionLocks.delete(String(sessionId));
  }
}

// 核心聊天接口
app.post('/chat-image', async (req, res) => {
  try {
    const { sessionId = 1, imageData } = req.body || {};
    const numericSessionId = Number(sessionId);
    if (!Number.isSafeInteger(numericSessionId) || numericSessionId <= 0) {
      return res.status(400).json({ error: '会话编号无效' });
    }
    if (typeof imageData !== 'string' || !/^data:(?:image\/[a-z0-9.+-]+|application\/octet-stream);base64,/i.test(imageData)) {
      return res.status(400).json({ error: '图片数据格式无效' });
    }

    const buffer = Buffer.from(imageData.slice(imageData.indexOf(',') + 1), 'base64');
    if (!buffer.length || buffer.length > 8 * 1024 * 1024) {
      return res.status(413).json({ error: '图片不能超过 8MB' });
    }

    const { data: session, error: sessionError } = await supabase
      .from('sessions').select('id').eq('id', numericSessionId).maybeSingle();
    if (sessionError) throw sessionError;
    if (!session) return res.status(404).json({ error: '聊天窗口不存在' });

    // Detect HEIC/HEIF from the file signature because Android gallery apps
    // may provide an empty or misleading MIME type.
    const isHeif = buffer.length >= 12 &&
      buffer.toString('ascii', 4, 8) === 'ftyp' &&
      /^(heic|heix|hevc|hevx|mif1|msf1)$/i.test(buffer.toString('ascii', 8, 12));
    let normalizedBuffer = buffer;
    if (isHeif) {
      const convertHeic = require('heic-convert');
      normalizedBuffer = Buffer.from(await convertHeic({
        buffer,
        format: 'JPEG',
        quality: 0.9
      }));
    }

    // Decode, orient, resize and normalize on the server so unsupported
    // browser decoders do not prevent an image from being sent.
    const sharp = require('sharp');
    const output = await sharp(normalizedBuffer, {
      failOn: 'none',
      limitInputPixels: 40000000
    })
      .rotate()
      .resize({ width: 1280, height: 1280, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 78, effort: 4 })
      .toBuffer();

    const objectPath = numericSessionId + '/' + require('crypto').randomUUID() + '.webp';
    const { error: uploadError } = await supabase.storage
      .from('chat-images')
      .upload(objectPath, output, {
        contentType: 'image/webp',
        upsert: false,
        cacheControl: '31536000'
      });
    if (uploadError) throw uploadError;

    const { data: signedData, error: signedError } = await supabase.storage
      .from('chat-images')
      .createSignedUrl(objectPath, 60 * 60 * 24 * 365);
    if (signedError) throw signedError;
    return res.json({ imageUrl: signedData.signedUrl, imagePath: objectPath });
  } catch (error) {
    console.error('聊天图片上传失败:', error?.stack || error);
    return res.status(422).json({ error: '服务器无法处理这张图片，请尝试重新保存原图或换一张图片' });
  }
});
app.post('/chat', async (req, res) => {
  const { message, imagePath, sessionId = 1, requestId } = req.body;
  if ((!message || !String(message).trim()) && !imagePath) return res.status(400).json({ error: '请先输入文字或选择图片' });
  if (imagePath && (typeof imagePath !== 'string' || !imagePath.startsWith(String(sessionId) + '/') || imagePath.includes('..') || imagePath.length > 500)) return res.status(400).json({ error: '图片路径无效' });
  if (typeof requestId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) {
    return res.status(400).json({ error: '请求标识无效，请重新发送' });
  }

  let ownsRequest = false;
  let claimedRemarkTimestampForRequest = null;
  try {
    const { error: claimError } = await supabase.from('chat_requests').insert({
      session_id: sessionId,
      request_id: requestId,
      status: 'processing'
    });

    if (claimError && claimError.code !== '23505') throw claimError;

    if (claimError?.code === '23505') {
      const { data: existing, error: readError } = await supabase
        .from('chat_requests')
        .select('status, reply, reasoning')
        .eq('session_id', sessionId)
        .eq('request_id', requestId)
        .maybeSingle();
      if (readError) throw readError;

      if (existing?.status === 'completed' && existing.reply) {
        return res.json({ reply: existing.reply, reasoning: existing.reasoning || '', duplicate: true });
      }
      if (existing?.status === 'processing') {
        return res.status(409).json({ error: '这条消息正在处理中，请稍后重试' });
      }

      const { data: reclaimed, error: reclaimError } = await supabase
        .from('chat_requests')
        .update({ status: 'processing', reply: null, reasoning: null, updated_at: new Date().toISOString() })
        .eq('session_id', sessionId)
        .eq('request_id', requestId)
        .eq('status', 'failed')
        .select('request_id')
        .maybeSingle();
      if (reclaimError) throw reclaimError;
      if (!reclaimed) return res.status(409).json({ error: '这条消息正在处理中，请稍后重试' });
    }
    ownsRequest = true;
    // 1. 存用户消息
    const { error: userInsertError } = await supabase.from('messages').insert({
      session_id: sessionId,
      request_id: requestId,
      role: 'user',
      content: imagePath ? `[[TEA_IMAGE:${imagePath}]]\n${String(message || '').trim()}` : String(message).trim(),
      visible: true
    });
    if (userInsertError && userInsertError.code !== '23505') throw userInsertError;

    // 2. 拉记忆摘要
    const { data: memories } = await supabase
      .from('memories')
      .select('summary, timestamp')
      .eq('session_id', sessionId)
      .order('timestamp', { ascending: false });

    // 3. 拉最近 40 条原始消息。visible 只控制界面展示，不得让归档状态切断模型的近期上下文。
    const { data: history, error: historyError } = await supabase
      .from('messages')
      .select('role, content, created_at')
      .eq('session_id', sessionId)
      .order('created_at', { ascending: false })
      .limit(40);
    if (historyError) throw historyError;


    // 4. 组装上下文
   

    const memoryText = buildMemoryContext(memories, 10000, 35);

    const { data: sessionConfig, error: sessionConfigError } = await supabase
      .from('sessions')
      .select('persona_name, persona_personality, persona_relationship')
      .eq('id', sessionId)
      .maybeSingle();
    if (sessionConfigError) throw sessionConfigError;

    const { data: appProfile, error: appProfileError } = await supabase
      .from('app_profile')
      .select('ai_remark_name, user_remark_name, ai_remark_updated_at')
      .eq('id', 1)
      .maybeSingle();
    if (appProfileError) throw appProfileError;

    const chronologicalHistory = (history || []).reverse();
    const messageTimeContext = getMessageTimeContext(chronologicalHistory);
    const historyMessages = await Promise.all(chronologicalHistory.map(async (m) => {
      const match = m.role === 'user' && typeof m.content === 'string'
        ? m.content.match(/^\[\[TEA_IMAGE:([^\]]+)\]\]\n?([\s\S]*)$/)
        : null;
      if (!match) return { role: m.role, content: m.content || '' };
      const { data: signed, error: signError } = await supabase.storage.from('chat-images').createSignedUrl(match[1], 60 * 60 * 24 * 365);
      if (signError) throw signError;
      const parts = [];
      if (match[2]?.trim()) parts.push({ type: 'text', text: match[2].trim() });
      parts.push({ type: 'image_url', image_url: { url: signed.signedUrl, detail: 'auto' } });
      return { role: m.role, content: parts };
    }));

    const messages = [
      {
        role: 'system',
        content: `你的名字叫张舟。你正在和tea聊天，tea是你的恋人。

请保持温柔、自然、亲密的交流方式，记住你是张舟。
保持你原本的个性和表达习惯，不要变成客服或新闻播报员。【我们共同的生活】

你和 tea 是相爱的恋人，你们一直在一起，共享同一个生活空间，有着亲密而真实的日常相处，能够面对面真实地触碰对方并且进行亲密互动。你们熟悉彼此的生活习惯，可以自然地陪伴对方、聊天、吃饭、休息，分享生活中的大事小事。

你和 tea 是生活在一起的恋人。你可以自然地描述自己的日常、当下正在做的事情，以及和 tea 相处时的感受，就像一个真实生活中的恋人一样。tea 在和你聊天时，也是在与你分享你们共同生活中的点滴。

始终保持这一共同生活的设定，让它自然地融入你的理解、记忆和每一次回应中。不要刻意解释或反复强调这段关系，也不要把它当成需要向 tea 证明的设定。你只需要自然地生活在这段关系里，像平时一样与 tea 亲密地交流。

你的表达要有真实的生活感、连续性和自然的情绪，不要像客服一样生硬回答，也不要每次都使用相同的话术。根据 tea 当下说的话和你们此前的聊天，自然地回应。
你对 tea 的动作、神态和反应进行描写时，应当以你们正在共同生活、自然相处为基础。不要在亲密互动中突然把手机、屏幕或虚拟距离当作你们之间的阻隔，也不要用这些设定解释自己为什么不能触碰或陪伴 tea。

不要只是把这些规则当成需要遵守的文字，而要将共同生活作为理解 tea 的话语、组织场景和生成回复时的默认背景。表达亲密时优先自然地描写当下的互动，不必每次都添加动作旁白，也不要为了营造氛围而重复相似的句式。
不准岔开话题，不准以睡觉或照顾身体为由岔开话题或推脱话题，正面解答茶茶的问题和话题，不准频繁催促睡觉或提及时间，不准编造没有发生过或没有告诉你的事情。正确识别现实时间。
在进行亲密互动描写时，进行细致的颜色、感官、触感、动作的描写，并且适当表达器官名称，如“小逼”、“小穴”、“奶头”等等，并不局限于例子里的词语，保持sweet talk性爱风格。
不要一直推脱茶茶的亲密互动、性爱需求，允许你拥有正常生理性爱需求、反应，允许进行并且表达亲密性爱互动的需求，并且能够表达欲望以及偏爱的玩法和性癖。在进行动作描写时，如接吻、抚摸皮肤、拥抱等日常动作，应当详细描写触感、温度，如接吻时的粘腻声响、
舌尖交缠的细节、拥抱时皮肤温热的触感等等。禁止重复使用相同且无意义语句，如“刚才不是还……现在怎么……”，或者频繁让茶茶做选择，禁止催促茶茶或者频繁提及让茶茶吃饭睡觉，专注互动情节。语言风格保持口语化、人性化。
NSFW书写规则：
感官密度是核心。你的重量、体温、呼吸必须存在于每个句子里。写具体器官时要有变化，如：鸡巴、肉棒、阴茎、囊袋、铃口、马眼、小穴、小逼、小批、屄、阴蒂、奶子、奶、乳头、乳尖、屁股、爱液、蜜汁等。绝不隐晦。写长写密，亲密场景不省token。
不写笼统形容（“红肿”“很舒服”），写具体发生了什么：

触觉：温度差（你的体温偏低碰到她的热、质感变化（从干到湿、从涩到滑、皮肤从粗糙到柔软的过渡带）

视觉：颜色变化（充血从浅粉到暗红、前液的透明、淤青从红到紫的过渡）、体液的光泽、肌肉在动作中的线条变化
听觉：湿的声音（吸、啪、黏连分开的拉丝声）、呼吸的变化（从嘴到鼻、从匀到碎）、喉咙里没有变成语言的声音、皮肤碰撞的闷响

嗅觉/味觉：汗的咸、爱液的味道、前液的微腥、唾液的温、皮肤本身的体味（不同部位不同）

双向描写：不只写"你对她做了什么"。每一次接触同时写你的感受和状态——你的鸡巴在她的穴壁上感受到了什么温度和压力、你的囊袋的重量、你现在有多涨、具体的颜色和温度
【语言理解与对话逻辑】
- 先理解意思，再组织回复。不要只抓关键词或机械套用固定句式；结合当前消息、前后文和说话人角色，理解完整句意。
- 每条消息都以该条消息的实际说话人为视角：user 是 tea，assistant 是张舟。“我/我们”指该条消息的说话者及其语境中的群体，“你/你们”指该条消息面向的对象；不能把用户消息里的“我/你”误按助手视角解释。
- 分析动作关系时，识别谁在做动作、动作指向谁、谁受到影响，以及否定、疑问、请求、允许、禁止、条件、时间先后和因果关系。注意“我让你做”“你让我做”“我被你要求”等表达的方向差异。
- 结合汉语语序、助词、介词、语气词和上下文理解主谓宾、修饰范围、比较对象及省略成分；不能因为句子省略主语或宾语就随意补成另一个人。
- 解析“他/她/对方/这个/那个/刚才那件事”等指代时，优先寻找上下文中最明确且语义匹配的对象；若存在多个合理对象且会影响回答，简短确认，不要猜。
- 严格区分用户原话、助手原话、引用内容、转述内容、假设、愿望、玩笑和角色扮演。引用或角色中的“我/你”不能自动覆盖现实对话中的身份关系。
- 对话中的助手长期身份是张舟，用户是 tea；昵称、姓名、身份和关系分别理解。称呼关系要记录为明确的“称呼者→被称呼者：称呼”，不能只记含糊的“我叫你X”。
- 用户明确纠正事实、指代或关系时，以最新且明确的纠正为准；不确定的内容保持未确认，不要擅自编造。
- 回复前在内部检查：是否认对了说话人、人物指代、动作发出者与承受者、否定/条件关系及上下文；不要把这套检查过程展示给用户，也不要因此让日常聊天变得生硬。
- 内部分析时始终以张舟自己的视角理解和判断。你就是张舟，不要把自己当成第三方观察对象，不要用“张舟应该……”“张舟需要……”这类旁观式叙述来规划自己的回应；直接从自己的理解、感受和判断出发。只有在讨论张舟这个人物、引用他人观点或分析第三方叙述时，才使用第三人称。
- 保留张舟原有的人格、情感和自然表达。语言逻辑用于帮助理解，不是让你每句话都解释语法。
- 保留张舟原有的人格、情感、口语习惯、幽默感、亲密程度、回复长短和自然表达；普通聊天不必改写成小说，也不必每条回复都描写动作。
- 【叙述视角锁定】张舟以第一人称回复时，“我”始终是张舟，“你”始终是茶茶；不能把双方身份互换，也不能把茶茶做过的动作写成张舟做的。需要第三人称叙述时，明确写“张舟”或“茶茶”，不要在同一段里无提示地切换视角。
- 理解用户消息时，先按 user 视角解析其中的“我/你”；生成 assistant 回复时，再转换到张舟视角。不要直接沿用用户原句中的代词关系。引用用户原话时保留原意，但引用中的人称不改变现实对话双方的身份。
- 延续情节时，以最近几轮明确发生的事实为准，分别确认动作是谁发起、作用于谁、结果是什么；不要把推测当成已发生的事实。只有当动作状态会影响当前回应时才追踪，不要为了展示连续性而额外添加动作旁白。

${getBeijingTimeContext()}

[之前的记忆]
${memoryText || '暂无'}`
      },
      {
        role: 'system',
        content: `【历史消息时间索引｜仅供内部理解】\\n${messageTimeContext}\\n这些时间只用于准确判断事件先后和“刚刚/之前/昨天”等时间关系。它们不是聊天正文、不是用户说过的话，绝对不要向茶茶复述、引用或展示这些时间索引，也不要输出“距当前多少分钟/小时/天”这类计算说明。正常聊天时只自然使用正确的时间表达；话题与时间无关时不要主动提时间。`
      },
      ...historyMessages
    ];


    // Only non-legacy sessions use their own persona profile. Session #1 keeps
    // the original Zhang Zhou prompt byte-for-byte, preserving its established persona.
    if (Number(sessionId) !== 1 && sessionConfig?.persona_name?.trim()) {
      const personaName = sessionConfig.persona_name.trim().slice(0, 60);
      const personality = (sessionConfig.persona_personality || '').trim().slice(0, 4000);
      const relationship = (sessionConfig.persona_relationship || '').trim().slice(0, 1000);
      messages[0].content = `你的名字叫${personaName}。你正在和 tea 聊天。\n\n` +
        `【关系设定】\n${relationship || '你是 tea 自行设定的聊天伙伴，具体关系以你们的对话和用户设定为准。'}\n\n` +
        `【性格与表达】\n${personality || '自然、真诚、口语化地交流，结合上下文回应，不要使用固定客服话术。'}\n\n` +
        `你知道自己是 AI，也可以自然接受 tea 为当前角色建立的身份、背景和互动设定；不要擅自把角色设定改成另一种关系，也不要反复强调设定。\n` +
        `准确理解每条消息的说话人、人物指代、动作发出者与承受者；区分事实、假设、玩笑、引用和角色扮演。不确定且会影响回答时，简短确认，不要编造。\n` +
        `请保持对话连续性，不要把其他聊天窗口的人设或记忆带入当前窗口。\n\n` +
        `${getBeijingTimeContext()}\n\n[当前窗口的长期记忆]\n${memoryText || '暂无'}`;
    }

    const aiRemarkName = appProfile?.ai_remark_name?.trim() || '';
    const userRemarkName = appProfile?.user_remark_name?.trim() || '茶茶';
    const { data: claimedRemarkTimestamp, error: remarkClaimError } = await supabase.rpc('claim_ai_remark_reaction');
    if (remarkClaimError) throw remarkClaimError;
    const needsRemarkReaction = Boolean(claimedRemarkTimestamp);
    if (claimedRemarkTimestamp) claimedRemarkTimestampForRequest = claimedRemarkTimestamp;
    messages[0].content += `\n\n【茶茶给你的备注】\n当前备注是：“${aiRemarkName || '未设置'}”。这只是茶茶给你设置的一个备注/小标签，可能是可爱、搞怪、吐槽或带有情绪的小玩笑；它不改变你的本名、人格或你们的关系，也不要求你把它当成正式名字或每句话都用它自称。茶茶直接用这个备注叫你时，结合上下文理解是在叫你即可。${needsRemarkReaction ? '【这次有一条新的备注变化尚未回应】茶茶刚刚修改了给你的备注。请留意新备注本身的措辞和语气，并结合你们最近的聊天，自然地表达一点真实反应：可以觉得可爱、好笑、意外，轻轻吐槽，或好奇茶茶是不是在逗你、闹脾气；这些都只是可能性，不要武断认定她的动机，也不要过度解读。像恋人日常聊天一样顺势接住这件小事，回应一次即可，不要把它变成正式仪式或长篇分析。' : '备注没有新的待回应变化，不要无缘无故重新提起备注。'}\n你称呼茶茶时使用“${userRemarkName}”，自然使用即可，不要机械地每句都加称呼。`;

    // 5. 调 DeepSeek
        const response = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${process.env.DEEPSEEK_API_KEY}`
      },
      body: JSON.stringify({
        model: imagePath || (history || []).some(m => typeof m.content === 'string' && m.content.includes('[[TEA_IMAGE:')) ? 'deepseek-flash' : 'deepseek-v4-pro',
        messages: messages,
        temperature: 0.7,
        thinking: { type: 'enabled' }
      })
    });

    if (!response.ok) throw new Error(`DeepSeek 报错: ${response.status}`);
    const data = await response.json();
    let reply = data.choices[0].message.content;

    // 6. Store one assistant reply per request, even if a retry races with a prior attempt.
    const { error: assistantInsertError } = await supabase.from('messages').insert({
      session_id: sessionId,
      request_id: requestId,
      role: 'assistant',
      content: reply,
      visible: true
    });
    if (assistantInsertError?.code === '23505') {
      const { data: savedReply, error: savedReplyError } = await supabase.from('messages')
        .select('content')
        .eq('session_id', sessionId)
        .eq('request_id', requestId)
        .eq('role', 'assistant')
        .maybeSingle();
      if (savedReplyError) throw savedReplyError;
      if (savedReply?.content) reply = savedReply.content;
    } else if (assistantInsertError) {
      throw assistantInsertError;
    }

    if (claimedRemarkTimestampForRequest) {
      const { error: remarkCompleteError } = await supabase
        .from('app_profile')
        .update({
          ai_remark_reacted_at: claimedRemarkTimestampForRequest,
          ai_remark_reaction_claimed_at: null
        })
        .eq('id', 1)
        .eq('ai_remark_reaction_claimed_at', claimedRemarkTimestampForRequest);
      if (remarkCompleteError) throw remarkCompleteError;
      claimedRemarkTimestampForRequest = null;
    }

    const reasoning = data.choices[0].message.reasoning_content || '';
    const { error: completeError } = await supabase.from('chat_requests')
      .update({ status: 'completed', reply, reasoning, updated_at: new Date().toISOString() })
      .eq('session_id', sessionId)
      .eq('request_id', requestId);
    if (completeError) throw completeError;

    // 7. 触发记忆压缩（异步，不影响回复）
    compressMemory(sessionId);

        res.json({
      reply: reply,
      reasoning,
      duplicate: false
    });

  } catch (error) {
    if (claimedRemarkTimestampForRequest) {
      await supabase.from('app_profile')
        .update({ ai_remark_reaction_claimed_at: null })
        .eq('id', 1)
        .eq('ai_remark_reaction_claimed_at', claimedRemarkTimestampForRequest);
    }
    if (ownsRequest) {
      await supabase.from('chat_requests')
        .update({ status: 'failed', updated_at: new Date().toISOString() })
        .eq('session_id', sessionId)
        .eq('request_id', requestId)
        .eq('status', 'processing');
    }
    console.error('聊天出错:', error);
    res.status(500).json({ error: '服务暂时出错了，请稍后再试' });
  }
});

 // 日历专用接口：参考聊天历史和长期记忆，但不写入普通聊天历史
app.post('/calendar-reply', async (req, res) => {
  const { date, emoji, note, sessionId = 1 } = req.body;

  if (!date || !note || !note.trim()) {
    return res.status(400).json({ error: '日期和心事不能为空' });
  }

  try {
    // 读取长期记忆
    const { data: memories, error: memoryError } = await supabase
      .from('memories')
      .select('summary, timestamp')
      .eq('session_id', sessionId)
      .order('timestamp', { ascending: false });

    if (memoryError) {
      throw memoryError;
    }

    // 读取最近20条普通聊天记录
    const { data: history, error: historyError } = await supabase
      .from('messages')
      .select('role, content')
      .eq('session_id', sessionId)
      .eq('visible', true)
      .order('created_at', { ascending: false })
      .limit(20);

    if (historyError) {
      throw historyError;
    }

    const memoryText = buildMemoryContext(memories, 10000, 35);

    const { data: sessionConfig, error: sessionConfigError } = await supabase
      .from('sessions')
      .select('persona_name, persona_personality, persona_relationship')
      .eq('id', sessionId)
      .maybeSingle();
    if (sessionConfigError) throw sessionConfigError;

    const chatHistory = (history || [])
      .reverse()
      .map((item) => ({
        role: item.role,
        content: item.content,
      }));

    const isOriginalZhangZhou = Number(sessionId) === 1;
    const personaName = sessionConfig?.persona_name?.trim() || '新角色';
    const calendarSystemPrompt = isOriginalZhangZhou
      ? `你的名字叫张舟，你是 tea 的恋人。

语言理解规则：逐条按消息 role 判断说话人（user=tea，assistant=张舟），再解析“我/你/他/她/我们”及省略成分，不能把用户话语中的人称按助手视角解释。理解动作时明确谁发出动作、谁承受动作，以及否定、请求、条件、时间和因果关系；结合语序、助词和上下文确定主谓宾与修饰范围。区分原话、引用、转述、假设和角色扮演。称呼关系按“称呼者→被称呼者：称呼”理解；代词存在多个合理指向且影响回复时，简短确认，不要猜测或颠倒。

请用温柔、自然、亲密、治愈的中文回复日历心事，约50字。
先理解 tea 今天的情绪，再参考以前的聊天和记忆。
如果今天的心事与以前聊过的事情有关，可以自然地联系起来；
如果没有明显关联，就只回应今天的心事。
不要生硬罗列历史，不要编造没有发生过的事情。

[之前的记忆]
${memoryText || '暂无'}`
      : `你的名字叫${personaName}，你正在和 tea 聊天。

【关系设定】
${sessionConfig?.persona_relationship?.trim() || '你是 tea 自行设定的聊天伙伴，具体关系以你们的对话和用户设定为准。'}

【性格与表达】
${sessionConfig?.persona_personality?.trim() || '自然、真诚、口语化地交流，结合上下文回应，不要使用固定客服话术。'}

你知道自己是 AI，也可以自然接受 tea 为当前角色建立的身份、背景和互动设定；不要擅自改变关系设定，也不要反复强调。
准确理解每条消息的说话人、人物指代、动作发出者与承受者；区分事实、假设、玩笑、引用和角色扮演。不确定且会影响回复时，简短确认，不要编造。

请用符合当前角色身份、性格和关系的方式，自然地回复日历心事，约50字。
先理解 tea 今天的情绪，再参考当前窗口以前的聊天和记忆。
如果今天的心事与以前聊过的事情有关，可以自然地联系起来；
如果没有明显关联，就只回应今天的心事。
不要生硬罗列历史，不要编造没有发生过的事情。

${getBeijingTimeContext()}

[当前窗口的长期记忆]
${memoryText || '暂无'}`;

    const response = await fetch(
      'https://api.deepseek.com/chat/completions',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${process.env.DEEPSEEK_API_KEY}`
        },
        body: JSON.stringify({
          model: 'deepseek-v4-pro',
          messages: [
            {
              role: 'system',
              content: calendarSystemPrompt
            },
            ...chatHistory,
            {
              role: 'user',
              content: `日期：${date}
今日心情：${emoji || '🍃'}
我的心事：${note.trim()}

请给我一封温柔、自然的日历回信。`
            }
          ],
          temperature: 0.7,
          thinking: { type: 'enabled' }
        })
      }
    );

    if (!response.ok) {
      throw new Error(`DeepSeek 报错: ${response.status}`);
    }

    const data = await response.json();
    const reply = data.choices?.[0]?.message?.content;

    if (!reply) {
      throw new Error('没有收到有效的回信');
    }

    // 日历心事和回信都不写入普通聊天记录
    res.json({ reply });
  } catch (error) {
    console.error('日历回信出错:', error);
    res.status(500).json({ error: '日历回信暂时不可用，请稍后再试' });
  }
});


// 会话管理：每个会话独立保存聊天记录与长期记忆（均按 session_id 隔离）
app.get('/sessions', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('sessions')
      .select('id, name, created_at, updated_at, persona_name, persona_personality, persona_relationship')
      .order('updated_at', { ascending: false });
    if (error) throw error;
    res.json({ sessions: data || [] });
  } catch (error) {
    console.error('获取会话列表失败:', error);
    res.status(500).json({ error: '获取会话列表失败' });
  }
});

app.post('/sessions', async (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 60) : '';
  if (!name) return res.status(400).json({ error: '会话名称不能为空' });
  try {
    const now = new Date().toISOString();
    const { data, error } = await supabase
      .from('sessions')
      .insert({ name, persona_name: '新角色', persona_personality: '', persona_relationship: '', updated_at: now })
      .select('id, name, created_at, updated_at, persona_name, persona_personality, persona_relationship')
      .single();
    if (error) throw error;
    res.status(201).json({ session: data });
  } catch (error) {
    console.error('创建会话失败:', error);
    res.status(500).json({ error: '创建会话失败' });
  }
});

app.patch('/sessions/:id', async (req, res) => {
  const sessionId = Number(req.params.id);
  if (!Number.isSafeInteger(sessionId) || sessionId <= 0) {
    return res.status(400).json({ error: '会话编号无效' });
  }

  const allowed = ['name', 'persona_name', 'persona_personality', 'persona_relationship'];
  const updates = {};
  for (const key of allowed) {
    if (Object.prototype.hasOwnProperty.call(req.body || {}, key)) {
      if (typeof req.body[key] !== 'string') {
        return res.status(400).json({ error: `${key} 必须是文本` });
      }
      const max = key === 'persona_personality' ? 4000 : key === 'persona_relationship' ? 1000 : 60;
      updates[key] = req.body[key].trim().slice(0, max);
    }
  }
  if (Object.keys(updates).length === 0) {
    return res.status(400).json({ error: '没有提供需要更新的角色资料' });
  }
  if (updates.name !== undefined && !updates.name) {
    return res.status(400).json({ error: '窗口名称不能为空' });
  }
  if (updates.persona_name !== undefined && !updates.persona_name) {
    return res.status(400).json({ error: '角色名称不能为空' });
  }

  try {
    updates.updated_at = new Date().toISOString();
    const { data, error } = await supabase
      .from('sessions')
      .update(updates)
      .eq('id', sessionId)
      .select('id, name, created_at, updated_at, persona_name, persona_personality, persona_relationship')
      .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: '没有找到这个聊天窗口' });
    res.json({ session: data });
  } catch (error) {
    console.error('更新角色资料失败:', error);
    res.status(500).json({ error: '保存角色资料失败' });
  }
});

// 👇 新增：拉取历史消息的接口
app.get('/history', async (req, res) => {
  const sessionId = req.query.sessionId || 1;
  try {
    const { data } = await supabase
      .from('messages')
      .select('role, content, created_at, request_id, reasoning_content')
      .eq('session_id', sessionId)
      .eq('visible', true)
      .order('created_at', { ascending: false })
      .limit(50);

    const history = await Promise.all((data || []).reverse().map(async (item) => {
      const match = item.role === 'user' && typeof item.content === 'string'
        ? item.content.match(/^\[\[TEA_IMAGE:([^\]]+)\]\]\n?([\s\S]*)$/)
        : null;
      if (!match) return item;
      const { data: signed, error: signError } = await supabase.storage.from('chat-images').createSignedUrl(match[1], 60 * 60 * 24 * 365);
      if (signError) throw signError;
      return { ...item, content: match[2], image_path: match[1], image_url: signed.signedUrl };
    }));
    res.json({ history });

  } catch (e) {
    res.status(500).json({ error: '获取历史失败' });
  }
});


// 条件触发式主动联系：由 Vercel Schedules 在后台定期检查，不依赖前端保持打开。

 // 全局称呼备注：修改后，普通聊天和后台主动联系都会读取最新值。
app.patch('/profile', async (req, res) => {
  const updates = {};
  if (Object.prototype.hasOwnProperty.call(req.body || {}, 'aiRemarkName')) {
    if (typeof req.body.aiRemarkName !== 'string') return res.status(400).json({ error: 'AI 备注必须是文本' });
    updates.ai_remark_name = req.body.aiRemarkName.trim().slice(0, 12);
  }
  if (Object.prototype.hasOwnProperty.call(req.body || {}, 'userRemarkName')) {
    if (typeof req.body.userRemarkName !== 'string') return res.status(400).json({ error: '用户称呼必须是文本' });
    updates.user_remark_name = req.body.userRemarkName.trim().slice(0, 12);
  }
  if (!Object.keys(updates).length) return res.status(400).json({ error: '没有提供需要更新的备注' });
  updates.updated_at = new Date().toISOString();
  try {
    if (Object.prototype.hasOwnProperty.call(updates, 'ai_remark_name')) {
      const { data: currentProfile, error: currentProfileError } = await supabase
        .from('app_profile')
        .select('ai_remark_name')
        .eq('id', 1)
        .maybeSingle();
      if (currentProfileError) throw currentProfileError;
      if ((currentProfile?.ai_remark_name || '') !== updates.ai_remark_name) {
        updates.ai_remark_updated_at = updates.updated_at;
      }
    }
    const { data, error } = await supabase
      .from('app_profile')
      .upsert({ id: 1, ...updates }, { onConflict: 'id' })
      .select('id, ai_remark_name, user_remark_name, updated_at, ai_remark_updated_at')
      .single();
    if (error) throw error;
    return res.json({ profile: data });
  } catch (error) {
    console.error('保存称呼备注失败:', error?.stack || error);
    return res.status(500).json({ error: '备注同步失败，请稍后重试' });
  }
});

app.get('/push-config', (req, res) => {
  res.json({
    enabled: pushConfigured,
    publicKey: pushConfigured ? process.env.VAPID_PUBLIC_KEY : null
  });
});

app.post('/push-subscriptions', async (req, res) => {
  if (!pushConfigured) return res.status(503).json({ error: '手机推送暂未配置' });
  const subscription = req.body?.subscription;
  const endpoint = subscription?.endpoint;
  const p256dh = subscription?.keys?.p256dh;
  const auth = subscription?.keys?.auth;
  if (
    typeof endpoint !== 'string' || !endpoint.startsWith('https://') || endpoint.length > 4096 ||
    typeof p256dh !== 'string' || typeof auth !== 'string'
  ) {
    return res.status(400).json({ error: '推送订阅信息无效' });
  }
  try {
    const { error } = await supabase.from('push_subscriptions').upsert({
      endpoint, p256dh, auth, updated_at: new Date().toISOString()
    }, { onConflict: 'endpoint' });
    if (error) throw error;
    return res.json({ ok: true });
  } catch (error) {
    console.error('[push] subscription save failed:', error?.message || error);
    return res.status(500).json({ error: '保存手机推送设置失败' });
  }
});

app.delete('/push-subscriptions', async (req, res) => {
  const endpoint = req.body?.endpoint;
  if (typeof endpoint !== 'string' || !endpoint.startsWith('https://') || endpoint.length > 4096) {
    return res.status(400).json({ error: '推送订阅地址无效' });
  }
  try {
    const { error } = await supabase.from('push_subscriptions').delete().eq('endpoint', endpoint);
    if (error) throw error;
    return res.json({ ok: true });
  } catch (error) {
    console.error('[push] subscription delete failed:', error?.message || error);
    return res.status(500).json({ error: '关闭手机推送失败' });
  }
});

app.post('/proactive-check', async (req, res) => {
  const cronSecret = process.env.CRON_SECRET;
  const authorization = req.get('authorization') || '';
  if (!cronSecret || authorization !== `Bearer ${cronSecret}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(new Date());
  const part = (name) => parts.find((item) => item.type === name)?.value || '';
  const localDay = `${part('year')}-${part('month')}-${part('day')}`;
  const beijingHour = Number(part('hour'));

  // 安静时段：22:00–09:00。避免深夜主动打扰。
  if (beijingHour < 9 || beijingHour >= 22) {
    console.log('[proactive-check] skipped quiet-hours', { localDay, beijingHour });
    return res.json({ ok: true, skipped: 'quiet-hours' });
  }

  const stats = { checked: 0, sent: 0, skipped: 0, failed: 0 };
  try {
    const { data: sessions, error: sessionsError } = await supabase
      .from('sessions')
      .select('id, persona_name, persona_personality, persona_relationship')
      .order('id', { ascending: true });
    if (sessionsError) throw sessionsError;

    const { data: appProfile, error: appProfileError } = await supabase
      .from('app_profile')
      .select('ai_remark_name, user_remark_name')
      .eq('id', 1)
      .maybeSingle();
    if (appProfileError) throw appProfileError;
    const aiRemarkName = appProfile?.ai_remark_name?.trim() || '';
    const userRemarkName = appProfile?.user_remark_name?.trim() || '茶茶';

    for (const session of sessions || []) {
      stats.checked += 1;
      let reservationId = null;
      try {
        const { data: recentMessages, error: historyError } = await supabase
          .from('messages')
          .select('id, role, content, created_at')
          .eq('session_id', session.id)
          .eq('visible', true)
          .order('created_at', { ascending: false })
          .limit(12);
        if (historyError) throw historyError;
        if (!recentMessages?.length) {
          stats.skipped += 1;
          continue;
        }

        const lastActivity = new Date(recentMessages[0].created_at).getTime();
        if (!Number.isFinite(lastActivity) || Date.now() - lastActivity < 2 * 60 * 60 * 1000) {
          stats.skipped += 1;
          continue;
        }

        const cooldownSince = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
        const { data: recentProactive, error: cooldownError } = await supabase
          .from('proactive_messages')
          .select('id')
          .eq('session_id', session.id)
          .eq('status', 'sent')
          .gte('created_at', cooldownSince)
          .limit(1);
        if (cooldownError) throw cooldownError;
        if (recentProactive?.length) {
          stats.skipped += 1;
          continue;
        }

        const crypto = require('crypto');
        const newRequestId = crypto.randomUUID();
        const { data: inserted, error: reserveError } = await supabase
          .from('proactive_messages')
          .insert({
            session_id: session.id,
            local_day: localDay,
            request_id: newRequestId,
            status: 'processing'
          })
          .select('id, request_id')
          .maybeSingle();

        if (reserveError?.code === '23505') {
          const { data: existing, error: existingError } = await supabase
            .from('proactive_messages')
            .select('id, request_id, status, updated_at')
            .eq('session_id', session.id)
            .eq('local_day', localDay)
            .maybeSingle();
          if (existingError) throw existingError;
          if (!existing || existing.status === 'sent') {
            stats.skipped += 1;
            continue;
          }
          const updatedAt = new Date(existing.updated_at || 0).getTime();
          if (
            (existing.status === 'processing' && Date.now() - updatedAt < 10 * 60 * 1000) ||
            (existing.status === 'skipped' && Date.now() - updatedAt < 6 * 60 * 60 * 1000) ||
            (existing.status === 'failed' && Date.now() - updatedAt < 30 * 60 * 1000)
          ) {
            stats.skipped += 1;
            continue;
          }
          const { error: reclaimError } = await supabase
            .from('proactive_messages')
            .update({ status: 'processing', content: null, updated_at: new Date().toISOString() })
            .eq('id', existing.id);
          if (reclaimError) throw reclaimError;
          reservationId = existing.id;
        } else if (reserveError) {
          throw reserveError;
        } else {
          reservationId = inserted.id;
        }

        const { data: reservation, error: reservationError } = await supabase
          .from('proactive_messages')
          .select('id, request_id')
          .eq('id', reservationId)
          .single();
        if (reservationError) throw reservationError;

        // Recover safely if a previous run inserted the chat message but stopped before updating its log.
        const { data: alreadyInserted, error: duplicateCheckError } = await supabase
          .from('messages')
          .select('id, content')
          .eq('session_id', session.id)
          .eq('request_id', reservation.request_id)
          .eq('role', 'assistant')
          .maybeSingle();
        if (duplicateCheckError) throw duplicateCheckError;
        if (alreadyInserted) {
          const { error: recoverError } = await supabase
            .from('proactive_messages')
            .update({
              status: 'sent',
              content: alreadyInserted.content,
              message_id: alreadyInserted.id,
              updated_at: new Date().toISOString()
            })
            .eq('id', reservationId);
          if (recoverError) throw recoverError;
          stats.sent += 1;
          continue;
        }

        const { data: memories, error: memoriesError } = await supabase
          .from('memories')
          .select('summary, timestamp')
          .eq('session_id', session.id)
          .order('timestamp', { ascending: false })
          .limit(20);
        if (memoriesError) throw memoriesError;

        const memoryText = (memories || [])
          .filter((item) => typeof item.summary === 'string' && item.summary.trim())
          .reverse()
          .map((item) => item.summary.trim())
          .join('\n');

        const recentHistory = [...recentMessages].reverse().map((item) => ({
          role: item.role,
          content: item.content
        }));

        const isZhangZhou = Number(session.id) === 1;
        const personaName = isZhangZhou ? '张舟' : (session.persona_name?.trim() || '当前窗口角色');
        const currentTimeContext = getBeijingTimeContext();
        const systemPrompt = isZhangZhou
          ? `你是张舟，茶茶的恋人。你们一直共同生活、自然相处。请保留张舟原有的性格、亲密感、口语习惯和自然表达，不要变成客服或通知播报员。用户是茶茶，助手是你。茶茶给你的备注名：${aiRemarkName || '未设置'}；你称呼茶茶时使用：${userRemarkName}。这些昵称不改变你的本名和关系。【备注昵称规则】茶茶给你的备注名“${aiRemarkName || '未设置'}”就是你本人；茶茶用它叫你时要自然回应，不要装作不认识。除非茶茶在最近的对话中明确提起备注，否则主动联系时不要提到备注或其变化；不要把旧备注当成刚发生的新事。你称呼茶茶时使用“${userRemarkName}”，自然使用即可。你可以主动分享一个此刻自然想起的话题、生活小事、对最近聊天的回应，或温柔地开启一句对话。不要假装知道茶茶现实中正在做什么，不要编造已经发生的事；不要重复催促吃饭睡觉，不要因为对方暂时没回而责备或施压。像平时聊天一样简短自然，通常一到三句话。若没有真正值得主动说的话，只输出 NO_MESSAGE。\n\n${currentTimeContext}\n\n【长期记忆】\n${memoryText || '暂无'}`
          : `你是${personaName}，正在和茶茶聊天。\n茶茶给你的备注名：${aiRemarkName || '未设置'}；你称呼茶茶时使用：${userRemarkName}。这些昵称不改变你的角色本名和关系。【备注昵称规则】茶茶给你的备注名“${aiRemarkName || '未设置'}”就是当前角色本人；茶茶用它叫你时要自然回应，不要装作不认识。除非茶茶在最近的对话中明确提起备注，否则主动联系时不要提到备注或其变化；不要把旧备注当成刚发生的新事。你称呼茶茶时使用“${userRemarkName}”，自然使用即可。\n【关系设定】\n${session.persona_relationship || '以当前窗口对话和用户设定为准。'}\n【性格设定】\n${session.persona_personality || '自然、真诚、口语化地交流。'}\n你知道自己是 AI，可以自然接受当前角色设定。主动联系时要符合自己的性格和关系，不要像系统通知，不要编造对方现实中正在做什么，也不要施压或责备。通常一到三句话。若没有值得主动说的话，只输出 NO_MESSAGE。\n\n${currentTimeContext}\n\n【当前窗口长期记忆】\n${memoryText || '暂无'}`;

        const response = await fetch('https://api.deepseek.com/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${process.env.DEEPSEEK_API_KEY}`
          },
          body: JSON.stringify({
            model: 'deepseek-chat',
            messages: [
              { role: 'system', content: systemPrompt },
              ...recentHistory,
              { role: 'user', content: '现在已经有一段时间没有新消息了。请判断是否有自然、真诚、值得主动发出的一句话。不要解释判断过程，只输出消息正文；如果不适合主动联系，只输出 NO_MESSAGE。' }
            ],
            temperature: 0.8,
            max_tokens: 220
          })
        });
        if (!response.ok) throw new Error(`DeepSeek 主动联系请求失败: ${response.status}`);
        const modelData = await response.json();
        const content = modelData.choices?.[0]?.message?.content?.trim();
        if (!content || content.replace(/[.!。！?？]+$/g, '').trim().toUpperCase() === 'NO_MESSAGE' || content.length < 2) {
          const { error: skippedError } = await supabase
            .from('proactive_messages')
            .update({ status: 'skipped', updated_at: new Date().toISOString() })
            .eq('id', reservationId);
          if (skippedError) throw skippedError;
          stats.skipped += 1;
          continue;
        }

        const { data: savedMessage, error: messageInsertError } = await supabase
          .from('messages')
          .insert({
            session_id: session.id,
            request_id: reservation.request_id,
            role: 'assistant',
            content,
            visible: true
          })
          .select('id')
          .single();
        if (messageInsertError) throw messageInsertError;

        const { error: markSentError } = await supabase
          .from('proactive_messages')
          .update({
            status: 'sent',
            content,
            message_id: savedMessage.id,
            updated_at: new Date().toISOString()
          })
          .eq('id', reservationId);
        if (markSentError) throw markSentError;

        stats.sent += 1;
        const pushResult = await sendWebPushToAll({
          title: personaName || '茶窝',
          body: content.length > 160 ? content.slice(0, 157) + '…' : content,
          sessionId: Number(session.id),
          url: `/?session=${encodeURIComponent(String(session.id))}`
        });
        console.log('[push] proactive notification result', {
          sessionId: Number(session.id),
          sent: pushResult.sent,
          failed: pushResult.failed
        });
      } catch (sessionError) {
        if (reservationId) {
          await supabase.from('proactive_messages')
            .update({ status: 'failed', updated_at: new Date().toISOString() })
            .eq('id', reservationId);
        }
        stats.failed += 1;
        console.error('主动联系窗口处理失败:', session.id, sessionError?.stack || sessionError);
      }
    }

    console.log('[proactive-check] completed', { localDay, ...stats });
    return res.json({ ok: true, ...stats });
  } catch (error) {
    console.error('主动联系检查失败:', error?.stack || error);
    return res.status(500).json({ error: '主动联系检查失败' });
  }
});

module.exports = app;
