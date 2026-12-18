/**
 * Netlify Serverless Function 代理轉發（CommonJS 相容版）
 * 用途：
 * 1. 生圖請求：改接 Cloudflare Workers AI (@cf/black-forest-labs/flux-1-schnell) 免綁卡免費生圖。
 * 2. 辨識請求：繼續使用 Gemini API（將 GEMINI_API_KEY 藏在後端環境變數中）。
 */
exports.handler = async (event) => {
  // 統一回傳 JSON 格式的標頭
  const jsonHeaders = { 'Content-Type': 'application/json' };

  // 只允許 POST 請求（瀏覽器直接開網址發送的是 GET，會回傳 405 代表後端已成功啟動）
  if (event.httpMethod !== 'POST') {
    return {
      statusCode: 405,
      headers: jsonHeaders,
      body: JSON.stringify({ error: 'Method Not Allowed' })
    };
  }

  try {
    // 解析前端傳來的模型名稱與請求內容
    let parsedBody = {};
    try {
      parsedBody = JSON.parse(event.body || '{}');
    } catch (parseErr) {
      return {
        statusCode: 400,
        headers: jsonHeaders,
        body: JSON.stringify({ error: '請求格式錯誤，無法解析 JSON' })
      };
    }

    const { model, payload } = parsedBody;
    if (!payload) {
      return {
        statusCode: 400,
        headers: jsonHeaders,
        body: JSON.stringify({ error: '缺少 payload 參數' })
      };
    }

    // 判斷此次請求是否需要 AI 產生圖片
    const isImageReq =
      Array.isArray(payload?.generationConfig?.responseModalities) &&
      payload.generationConfig.responseModalities.includes('IMAGE');

    // ====== 分支 A：生圖請求 -> 改走 Cloudflare Workers AI（免費免綁卡） ======
    if (isImageReq) {
      // 去除複製時可能多帶到的前後空白或換行
      const cfAccountId = (process.env.CF_ACCOUNT_ID || '').trim();
      const cfApiToken = (process.env.CF_API_TOKEN || '').trim();

      if (!cfAccountId || !cfApiToken) {
        return {
          statusCode: 500,
          headers: jsonHeaders,
          body: JSON.stringify({
            error: '後端尚未設定 Cloudflare 環境變數 (CF_ACCOUNT_ID 或 CF_API_TOKEN)'
          })
        };
      }

      // 從前端傳來的 Gemini payload 取出文字提示詞，並限制長度在 Cloudflare 上限 2048 字元內
      const rawPrompt = payload?.contents?.[0]?.parts?.find((p) => p && p.text)?.text ||
        'Full body fashion lookbook photo, stylish modern outfit, soft natural daylight';
      const promptText = rawPrompt.trim().slice(0, 2048);

      const cfUrl = `https://api.cloudflare.com/client/v4/accounts/${cfAccountId}/ai/run/@cf/black-forest-labs/flux-1-schnell`;
      const cfRes = await fetch(cfUrl, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${cfApiToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          prompt: promptText,
          // FLUX.1 [schnell] 的官方參數名稱為 steps（上限 8），傳入 num_steps 會回傳 400
          steps: 4
        })
      });

      const cfRaw = await cfRes.text();
      let cfData = null;
      try {
        cfData = JSON.parse(cfRaw);
      } catch (e) {
        return {
          statusCode: 502,
          headers: jsonHeaders,
          body: JSON.stringify({ error: cfRaw || 'Cloudflare Workers AI 回傳非 JSON 內容' })
        };
      }

      if (!cfRes.ok || !cfData?.result?.image) {
        return {
          statusCode: cfRes.status || 502,
          headers: jsonHeaders,
          body: JSON.stringify({
            error: cfData?.errors?.[0]?.message || cfRaw || 'Cloudflare 生圖失敗'
          })
        };
      }

      // 將 Cloudflare 回傳的 Base64 圖片包裝成前端原本預期的 Gemini 格式（前端免改程式！）
      return {
        statusCode: 200,
        headers: jsonHeaders,
        body: JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    inlineData: {
                      mimeType: 'image/jpeg',
                      data: cfData.result.image
                    }
                  }
                ]
              }
            }
          ]
        })
      };
    }

    // ====== 分支 B：非生圖請求（如拍照辨識衣服）-> 繼續走 Gemini API ======
    // 讀取 Netlify 後台環境變數中的 Gemini API Key（同步去除多餘空白）
    const apiKey = (process.env.GEMINI_API_KEY || '').trim();
    if (!apiKey) {
      return {
        statusCode: 500,
        headers: jsonHeaders,
        body: JSON.stringify({ error: '後端尚未設定環境變數 GEMINI_API_KEY' })
      };
    }

    // 預設模型設定（辨識衣服使用穩定文字/視覺模型）
    const targetModel = model || 'gemini-3-flash-preview';

    // 依序嘗試候選模型（去除重複與空值），提高不同帳號與區域的成功率
    const candidateModels = [
      targetModel,
      'gemini-3-flash-preview',
      'gemini-2.5-flash'
    ].filter((v, i, arr) => Boolean(v) && arr.indexOf(v) === i);

    let lastStatus = 500;
    let lastData = null;

    for (const currentModel of candidateModels) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${currentModel}:generateContent?key=${apiKey}`;

      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify(payload)
        });

        const rawText = await res.text();
        let data = null;
        try {
          data = JSON.parse(rawText);
        } catch (jsonErr) {
          data = { error: rawText || `上游服務回傳非 JSON 內容 (HTTP ${res.status})` };
        }

        lastStatus = res.status;
        lastData = data;

        if (res.ok) {
          return {
            statusCode: 200,
            headers: jsonHeaders,
            body: JSON.stringify(data)
          };
        }
      } catch (fetchErr) {
        lastStatus = 502;
        lastData = { error: fetchErr.message || `連線至模型 ${currentModel} 失敗` };
      }
    }

    // 若所有候選模型皆未成功，回傳最後一次的狀態碼與錯誤細節供除錯
    return {
      statusCode: lastStatus,
      headers: jsonHeaders,
      body: JSON.stringify(lastData || { error: 'Gemini API 呼叫失敗' })
    };
  } catch (err) {
    return {
      statusCode: 500,
      headers: jsonHeaders,
      body: JSON.stringify({ error: err.message || 'Serverless Function Error' })
    };
  }
};
