/**
 * Cloudflare Worker — Buffer Premium de Armazenamento, WAF e CDN
 * 
 * Recursos integrados:
 * 1. WAF de IP: Permite webhooks Meta apenas de IPs oficiais da Meta.
 * 2. Contingência SQL: Buffer estruturado usando Cloudflare D1 em caso de queda do servidor.
 * 3. CDN R2 Bucket: Upload de arquivos e imagens salvos no R2 e servidos via subdomínio customizado.
 * 4. Failover Silencioso: Bypass automático para a API principal se os limites da Cloudflare estourarem.
 */

// Lista de blocos de IP oficiais da Meta (CIDR blocks) para validação no WAF
const META_IP_RANGES = [
  "173.252.64.0/18",
  "157.240.0.0/16",
  "129.134.0.0/16",
  "185.60.216.0/22",
  "204.15.20.0/22"
];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const BACKEND_URL = env.BACKEND_API_URL || "https://api.seudominio.com.br";
    const CDN_SUBDOMAIN = env.CDN_SUBDOMAIN || "https://cdn.seudominio.com.br";
    const D1_DB = env.D1_DATABASE;
    const R2_BUCKET = env.KOMEXA_MEDIA_BUCKET;

    // Rota de Flush: Reprocessamento manual ou automático da fila D1 SQL
    if (url.pathname === "/contingency/flush") {
      return await handleFlush(BACKEND_URL, D1_DB);
    }

    // Rota de Mídia: Upload direto para o Cloudflare R2 servido via CDN Subdomain
    if (request.method === "POST" && url.pathname === "/api/media/upload") {
      return await handleMediaUpload(request, R2_BUCKET, CDN_SUBDOMAIN);
    }

    // Intercepta Webhooks da Meta enviados via POST
    if (request.method === "POST" && url.pathname.startsWith("/api/meta/webhook")) {
      // 1. WAF de IP de Origem (Bypass se estiver em modo desenvolvimento)
      const isDev = env.CLOUDFLARE_ENV === "development";
      const clientIp = request.headers.get("CF-Connecting-IP") || request.headers.get("x-real-ip");
      if (!isDev && clientIp && !isMetaIp(clientIp)) {
        return new Response("Unauthorized IP Source", { status: 403 });
      }

      const payloadText = await request.text();
      const headers = new Headers(request.headers);

      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 8000); // 8s Timeout

        const response = await fetch(`${BACKEND_URL}${url.pathname}${url.search}`, {
          method: "POST",
          headers: headers,
          body: payloadText,
          signal: controller.signal
        });

        clearTimeout(timeoutId);

        // Se o servidor de destino retornar erro crítico (5xx), joga na contingência D1 SQL
        if (response.status >= 500) {
          await saveToD1Buffer(D1_DB, url.pathname, url.search, headers, payloadText);
          return new Response(JSON.stringify({ status: "contingency_active", message: "Server offline. Message saved in D1 SQL." }), {
            status: 202,
            headers: { "Content-Type": "application/json" }
          });
        }

        const responseBody = await response.text();
        return new Response(responseBody, {
          status: response.status,
          headers: response.headers
        });

      } catch (error) {
        // Se der timeout ou falha de conexão física, joga na contingência D1 SQL
        await saveToD1Buffer(D1_DB, url.pathname, url.search, headers, payloadText);
        return new Response(JSON.stringify({ status: "contingency_active", message: "Connection failed. Message saved in D1 SQL." }), {
          status: 202,
          headers: { "Content-Type": "application/json" }
        });
      }
    }

    // Pass-through padrão para qualquer outra rota
    return fetch(`${BACKEND_URL}${url.pathname}${url.search}`, request);
  }
};

/**
 * Validador de IPs da Meta com base em blocos CIDR
 */
function isMetaIp(ip) {
  return META_IP_RANGES.some(range => ipInSandbox(ip, range));
}

function ipInSandbox(ip, range) {
  try {
    const [rangeIp, bits] = range.split("/");
    const mask = ~(2 ** (32 - parseInt(bits)) - 1);
    
    const ipInt = ipToLong(ip);
    const rangeIpInt = ipToLong(rangeIp);
    
    return (ipInt & mask) === (rangeIpInt & mask);
  } catch (e) {
    return false;
  }
}

function ipToLong(ip) {
  return ip.split(".").reduce((acc, octet) => (acc << 8) + parseInt(octet, 10), 0) >>> 0;
}

/**
 * Armazena o webhook no banco de dados D1 SQL
 */
async function saveToD1Buffer(db, pathname, search, headers, body) {
  if (!db) return;
  const id = crypto.randomUUID();
  const headersJson = JSON.stringify(Array.from(headers.entries()));
  await db.prepare(
    "INSERT INTO buffered_webhooks (id, pathname, search, headers, body) VALUES (?, ?, ?, ?, ?)"
  ).bind(id, pathname, search, headersJson, body).run();
}

/**
 * Executa o upload de arquivos para o Cloudflare R2
 */
async function handleMediaUpload(request, bucket, cdnSubdomain) {
  if (!bucket) {
    return new Response("R2 Bucket not configured", { status: 500 });
  }

  try {
    const formData = await request.formData();
    const file = formData.get("file");
    const tenantId = formData.get("tenantId") || "general";

    if (!file) {
      return new Response("No file provided", { status: 400 });
    }

    const filename = `${tenantId}/${crypto.randomUUID()}-${file.name}`;
    await bucket.put(filename, file.stream(), {
      httpMetadata: { contentType: file.type }
    });

    const fileUrl = `${cdnSubdomain}/${filename}`;
    return new Response(JSON.stringify({ success: true, url: fileUrl }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  } catch (ex) {
    return new Response(JSON.stringify({ success: false, error: ex.message }), {
      status: 500,
      headers: { "Content-Type": "application/json" }
    });
  }
}

/**
 * Envia as mensagens do banco D1 de volta ao servidor principal na ordem correta
 */
async function handleFlush(backendUrl, db) {
  if (!db) {
    return new Response("D1 Database not configured", { status: 500 });
  }

  const { results } = await db.prepare(
    "SELECT * FROM buffered_webhooks ORDER BY created_at ASC"
  ).all();

  let successCount = 0;
  let failCount = 0;

  for (const row of results) {
    try {
      const response = await fetch(`${backendUrl}${row.pathname}${row.search}`, {
        method: "POST",
        headers: new Headers(JSON.parse(row.headers)),
        body: row.body
      });

      if (response.ok) {
        await db.prepare("DELETE FROM buffered_webhooks WHERE id = ?").bind(row.id).run();
        successCount++;
      } else {
        failCount++;
      }
    } catch (e) {
      failCount++;
    }
  }

  return new Response(JSON.stringify({
    status: "flush_complete",
    processed: results.length,
    success: successCount,
    failed: failCount
  }), {
    status: 200,
    headers: { "Content-Type": "application/json" }
  });
}
