/**
 * Netlify Serverless Function 代理轉發 Gemini API（CommonJS 相容版）
 * 用途：將 GEMINI_API_KEY 安全地藏在 Netlify 後端環境變數中，
 * 讓訪客開啟網頁免填 Key 也能直接使用 AI 生圖與衣服辨識功能。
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
    // 讀取 Netlify 後台環境變數中的 Gemini API Key
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return {
        statusCode: 500,
        headers: jsonHeaders,
        body: JSON.stringify({ error: '後端尚未設定環境變數 GEMINI_API_KEY' })
      };
    }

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

    // 預設模型設定（文字／辨識與生圖各自對應穩定模型）
    const targetModel = model || (isImageReq ? 'gemini-3.1-flash-image' : 'gemini-3-flash-preview');

    // 依序嘗試候選模型（去除重複與空值），提高不同帳號與區域的成功率
    const candidateModels = (
      isImageReq
        ? [
            targetModel,
            'gemini-3.1-flash-image',
            'gemini-3.1-flash-lite-image',
            'gemini-2.5-flash-image'
          ]
        : [
            targetModel,
            'gemini-3-flash-preview',
            'gemini-2.5-flash'
          ]
    ).filter((v, i, arr) => Boolean(v) && arr.indexOf(v) === i);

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

        // 先讀取文字再嘗試解析 JSON，避免遇到非 JSON 錯誤頁導致程式直接崩潰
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
          // 非生圖請求（如衣服辨識）直接回傳結果
          if (!isImageReq) {
            return {
              statusCode: 200,
              headers: jsonHeaders,
              body: JSON.stringify(data)
            };
          }

          // 生圖請求須確認回應內確實包含 inlineData 圖片資料才算成功
          const hasImage = data?.candidates?.[0]?.content?.parts?.some(
            (part) => part && part.inlineData && part.inlineData.data
          );
          if (hasImage) {
            return {
              statusCode: 200,
              headers: jsonHeaders,
              body: JSON.stringify(data)
            };
          }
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