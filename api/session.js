async function upstash(restUrl, token, command) {
  const res = await fetch(restUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(command),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Upstash error ${res.status}: ${text}`);
  }
  return res.json();
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();

  const restUrl = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;

  if (!restUrl || !token) {
    return res.status(500).json({
      error: 'Session storage not configured. Add UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN to Vercel environment variables.',
    });
  }

  // GET — desktop polls for session result; phone checks heartbeat
  if (req.method === 'GET') {
    const { id, alive, dict } = req.query;

    // Desktop pulls dictation chunks sent from the phone: ?dict=SESSION_ID
    if (dict) {
      try {
        const { result } = await upstash(restUrl, token, ['LRANGE', `ds:dict:${dict}`, 0, -1]);
        return res.status(200).json({ chunks: Array.isArray(result) ? result : [] });
      } catch (err) {
        console.error('Session dictation GET error:', err);
        return res.status(500).json({ error: err.message });
      }
    }

    // Phone heartbeat check: ?alive=SESSION_ID
    if (alive) {
      try {
        const { result } = await upstash(restUrl, token, ['GET', `ds:alive:${alive}`]);
        return res.status(200).json({ alive: !!result });
      } catch (err) {
        return res.status(200).json({ alive: false });
      }
    }

    if (!id) return res.status(400).json({ error: 'Missing session id' });

    try {
      const { result } = await upstash(restUrl, token, ['GET', `ds:session:${id}`]);
      if (!result) return res.status(200).json({ ready: false });
      const data = JSON.parse(result);
      return res.status(200).json({ ready: true, ...data });
    } catch (err) {
      console.error('Session GET error:', err);
      return res.status(500).json({ error: err.message });
    }
  }

  // DELETE — desktop clears session so old data isn't re-picked-up after New
  if (req.method === 'DELETE') {
    const { id, dict, consumed } = req.query;

    // Desktop acknowledges the first N dictation chunks it has taken: ?dict=ID&consumed=N
    if (dict) {
      const n = parseInt(consumed, 10);
      if (!Number.isInteger(n) || n < 1) return res.status(400).json({ error: 'Missing consumed count' });
      try {
        await upstash(restUrl, token, ['LTRIM', `ds:dict:${dict}`, n, -1]);
        return res.status(200).json({ ok: true });
      } catch (err) {
        console.error('Session dictation DELETE error:', err);
        return res.status(500).json({ error: err.message });
      }
    }

    if (!id) return res.status(400).json({ error: 'Missing session id' });
    try {
      await upstash(restUrl, token, ['DEL', `ds:session:${id}`]);
      return res.status(200).json({ ok: true });
    } catch (err) {
      console.error('Session DELETE error:', err);
      return res.status(500).json({ error: err.message });
    }
  }

  // POST — phone saves transcription result
  if (req.method === 'POST') {
    let body = req.body;
    if (!body || typeof body === 'string') {
      try { body = JSON.parse(body || '{}'); } catch {
        return res.status(400).json({ error: 'Invalid JSON body' });
      }
    }

    const { sessionId, heartbeat, dictation, mode, history, examination, assessment_and_plan, document, icd10_codes, cpt_codes } = body;
    if (!sessionId) return res.status(400).json({ error: 'Missing sessionId' });

    // Phone dictation — append a text chunk for the desktop to pull (kept 1 hour, removed once pulled)
    if (typeof dictation === 'string') {
      const text = dictation.trim().slice(0, 20000);
      if (!text) return res.status(400).json({ error: 'Empty dictation' });
      try {
        await upstash(restUrl, token, ['RPUSH', `ds:dict:${sessionId}`, text]);
        await upstash(restUrl, token, ['EXPIRE', `ds:dict:${sessionId}`, 3600]);
        return res.status(200).json({ ok: true });
      } catch (err) {
        console.error('Session dictation POST error:', err);
        return res.status(500).json({ error: err.message });
      }
    }

    // Desktop heartbeat — just refresh the alive key, don't touch session data
    if (heartbeat) {
      try {
        await upstash(restUrl, token, ['SET', `ds:alive:${sessionId}`, '1', 'EX', 30]);
        return res.status(200).json({ ok: true });
      } catch (err) {
        return res.status(200).json({ ok: false });
      }
    }

    try {
      const value = JSON.stringify({ mode, history, examination, assessment_and_plan, document, icd10_codes, cpt_codes });
      // Store for 2 hours (7200 seconds)
      await upstash(restUrl, token, ['SET', `ds:session:${sessionId}`, value, 'EX', 7200]);
      // Also refresh the alive key so phone knows this session is active
      await upstash(restUrl, token, ['SET', `ds:alive:${sessionId}`, '1', 'EX', 30]);
      return res.status(200).json({ ok: true });
    } catch (err) {
      console.error('Session POST error:', err);
      return res.status(500).json({ error: err.message });
    }
  }

  return res.status(405).json({ error: 'Method not allowed' });
}
