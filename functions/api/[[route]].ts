import { Hono } from 'hono'
import { handle } from 'hono/cloudflare-pages'
import { basicAuth } from 'hono/basic-auth'
import { AwsClient } from 'aws4fetch'
import { setCookie, getCookie } from 'hono/cookie' // 确保引入 cookie 辅助函数

type Bindings = {
  AUTH_USER: string
  AUTH_PASSWORD: string
  S3_ENDPOINT: string
  S3_BUCKET_NAME: string
  S3_ACCESS_KEY_ID: string
  S3_SECRET_ACCESS_KEY: string
  S3_REGION: string
  S3_PUBLIC_DOMAIN?: string
}

interface FileItem {
  key: string
  isFolder: boolean
  uploaded?: string
  size?: number
  url?: string
}

const app = new Hono<{ Bindings: Bindings }>()
const api = app.basePath('/api')

const getS3Client = (env: Bindings) => {
  return new AwsClient({
    accessKeyId: env.S3_ACCESS_KEY_ID,
    secretAccessKey: env.S3_SECRET_ACCESS_KEY,
    service: 's3',
    region: env.S3_REGION || 'auto',
  })
}

// === 通用 S3 工具函数 ===
const encodeKey = (key: string) => key.split('/').map(encodeURIComponent).join('/')

const objectUrl = (env: Bindings, key: string) =>
  `${env.S3_ENDPOINT}/${env.S3_BUCKET_NAME}/${encodeKey(key)}`

const decodeXml = (value: string) =>
  value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')

const escapeXml = (value: string) =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')

// 统一成以 / 结尾的前缀形式（根目录为 ''）
const normalizePrefix = (prefix?: string) => {
  const clean = (prefix || '').replace(/^\/+/, '')
  if (!clean) return ''
  return clean.endsWith('/') ? clean : `${clean}/`
}

const parentOf = (key: string) => {
  const trimmed = key.endsWith('/') ? key.slice(0, -1) : key
  const slash = trimmed.lastIndexOf('/')
  return slash === -1 ? '' : trimmed.slice(0, slash + 1)
}

const baseNameOf = (key: string) => {
  const trimmed = key.endsWith('/') ? key.slice(0, -1) : key
  return trimmed.slice(trimmed.lastIndexOf('/') + 1)
}

const mapLimit = async <T>(items: T[], limit: number, fn: (item: T) => Promise<void>) => {
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const item = items[cursor++]
      await fn(item)
    }
  })
  await Promise.all(workers)
}

// 递归列出前缀下所有对象 Key（分页拉全）
const listAllKeys = async (client: AwsClient, env: Bindings, prefix: string): Promise<string[]> => {
  const keys: string[] = []
  let token: string | undefined

  do {
    const url = new URL(`${env.S3_ENDPOINT}/${env.S3_BUCKET_NAME}`)
    url.searchParams.set('list-type', '2')
    url.searchParams.set('prefix', prefix)
    if (token) url.searchParams.set('continuation-token', token)

    const res = await client.fetch(url.toString())
    if (!res.ok) throw new Error(`ListObjectsV2 failed (${res.status}): ${await res.text()}`)

    const xml = await res.text()
    const blocks = xml.split('<Contents>')
    for (let i = 1; i < blocks.length; i++) {
      const match = blocks[i].match(/<Key>(.*?)<\/Key>/)
      if (match) keys.push(decodeXml(match[1]))
    }

    const nextToken = xml.match(/<NextContinuationToken>(.*?)<\/NextContinuationToken>/)
    token = /<IsTruncated>true<\/IsTruncated>/.test(xml) && nextToken ? decodeXml(nextToken[1]) : undefined
  } while (token)

  return keys
}

const copyObject = async (client: AwsClient, env: Bindings, srcKey: string, destKey: string) => {
  const res = await client.fetch(objectUrl(env, destKey), {
    method: 'PUT',
    headers: {
      'x-amz-copy-source': `/${env.S3_BUCKET_NAME}/${encodeKey(srcKey)}`,
    },
  })
  if (!res.ok) throw new Error(`Copy ${srcKey} -> ${destKey} failed (${res.status}): ${(await res.text()).slice(0, 200)}`)
}

const deleteObject = async (client: AwsClient, env: Bindings, key: string) => {
  const res = await client.fetch(objectUrl(env, key), { method: 'DELETE' })
  if (!res.ok && res.status !== 404) throw new Error(`Delete ${key} failed (${res.status})`)
}

// 批量删除：优先使用 DeleteObjects（1000 个一批），不支持时自动降级为逐个删除
const deleteObjects = async (client: AwsClient, env: Bindings, keys: string[]): Promise<string[]> => {
  const failures: string[] = []

  for (let i = 0; i < keys.length; i += 1000) {
    const chunk = keys.slice(i, i + 1000)
    const body = `<?xml version="1.0" encoding="UTF-8"?><Delete><Quiet>true</Quiet>${chunk
      .map((key) => `<Object><Key>${escapeXml(key)}</Key></Object>`)
      .join('')}</Delete>`

    let batchOk = false
    try {
      const res = await client.fetch(`${env.S3_ENDPOINT}/${env.S3_BUCKET_NAME}?delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/xml' },
        body,
      })
      if (res.ok) {
        batchOk = true
        // Quiet 模式仍会返回失败条目
        const xml = await res.text()
        const errorBlocks = xml.split('<Error>')
        for (let j = 1; j < errorBlocks.length; j++) {
          const match = errorBlocks[j].match(/<Key>(.*?)<\/Key>/)
          if (match) failures.push(decodeXml(match[1]))
        }
      } else {
        await res.text()
      }
    } catch {
      batchOk = false
    }

    if (!batchOk) {
      await mapLimit(chunk, 6, async (key) => {
        try {
          await deleteObject(client, env, key)
        } catch {
          failures.push(key)
        }
      })
    }
  }

  return [...new Set(failures)]
}

type TransferOutcome = { count: number; skipped: number; failures: string[] }

// 复制/移动：文件直接处理，文件夹按前缀展开为逐个对象
const transferObjects = async (
  client: AwsClient,
  env: Bindings,
  sources: string[],
  rawDestPrefix: string,
  move: boolean
): Promise<TransferOutcome> => {
  const destPrefix = normalizePrefix(rawDestPrefix)
  const outcome: TransferOutcome = { count: 0, skipped: 0, failures: [] }

  for (const source of sources) {
    if (!source) continue

    if (source.endsWith('/')) {
      // 粘贴时保留文件夹自身名字：dest/源文件夹名/...
      const targetPrefix = `${destPrefix}${baseNameOf(source)}/`

      // 不能把文件夹复制/移动到自己或自己的子目录
      if (targetPrefix === source || destPrefix === source || targetPrefix.startsWith(source)) {
        outcome.skipped++
        continue
      }

      let keys: string[] = []
      try {
        keys = await listAllKeys(client, env, source)
      } catch {
        outcome.failures.push(source)
        continue
      }
      if (keys.length === 0) {
        outcome.skipped++
        continue
      }

      const failedSources: string[] = []
      await mapLimit(keys, 6, async (srcKey) => {
        try {
          await copyObject(client, env, srcKey, targetPrefix + srcKey.slice(source.length))
          outcome.count++
        } catch {
          failedSources.push(srcKey)
        }
      })
      outcome.failures.push(...failedSources)

      // 只有全部复制成功才删除源，避免移动后源目录残缺
      if (move && failedSources.length === 0) {
        outcome.failures.push(...(await deleteObjects(client, env, keys)))
      }
    } else {
      const destKey = destPrefix + baseNameOf(source)
      if (destKey === source) {
        outcome.skipped++
        continue
      }
      try {
        await copyObject(client, env, source, destKey)
        outcome.count++
        if (move) await deleteObject(client, env, source)
      } catch {
        outcome.failures.push(source)
      }
    }
  }

  return outcome
}

// === MIME 类型映射表 ===
function getMimeType(filename: string): string {
  const ext = filename.split('.').pop()?.toLowerCase();
  switch (ext) {
    case 'mp4': return 'video/mp4';
    case 'webm': return 'video/webm';
    case 'mov': return 'video/quicktime';
    case 'mkv': return 'video/x-matroska';
    case 'avi': return 'video/x-msvideo';
    case 'mp3': return 'audio/mpeg';
    case 'wav': return 'audio/wav';
    case 'm4a': return 'audio/mp4';
    case 'aac': return 'audio/aac';
    case 'jpg': case 'jpeg': return 'image/jpeg';
    case 'png': return 'image/png';
    case 'gif': return 'image/gif';
    case 'webp': return 'image/webp';
    case 'svg': return 'image/svg+xml';
    case 'pdf': return 'application/pdf';
    case 'txt': return 'text/plain';
    case 'html': return 'text/html';
    case 'css': return 'text/css';
    case 'js': return 'text/javascript';
    case 'json': return 'application/json';
    default: return 'application/octet-stream';
  }
}

// === 鉴权中间件 (修改版：基于 Cookie) ===
api.use('/*', async (c, next) => {
  // 1. 如果是登录接口，直接放行
  if (c.req.path === '/api/login') {
    return next()
  }

  // 2. 检查 Cookie
  const session = getCookie(c, 'auth_session')
  const correctAuth = btoa(`${c.env.AUTH_USER}:${c.env.AUTH_PASSWORD}`)

  // 3. 如果 Cookie 不存在或不对，返回 401
  if (!session || session !== correctAuth) {
    return c.json({ error: 'Unauthorized' }, 401)
  }

  // 验证通过，继续
  await next()
})

// === 新增 API: 登录接口 ===
api.post('/login', async (c) => {
  const body = await c.req.json()
  const { username, password } = body

  if (username === c.env.AUTH_USER && password === c.env.AUTH_PASSWORD) {
    // 生成 Token (这里简单用 base64，生产环境建议用更复杂的签名)
    const token = btoa(`${username}:${password}`)
    
    // 设置 Cookie (HttpOnly, 7天过期)
    setCookie(c, 'auth_session', token, {
      path: '/',
      secure: true,
      httpOnly: true,
      maxAge: 60 * 60 * 24 * 7,
      sameSite: 'Strict',
    })
    
    return c.json({ success: true })
  }
  
  return c.json({ success: false, error: '用户名或密码错误' }, 401)
})

// === API 1: 获取列表  ===
api.get('/list', async (c) => {
  const client = getS3Client(c.env)
  const prefix = c.req.query('prefix') || ''
  const url = new URL(`${c.env.S3_ENDPOINT}/${c.env.S3_BUCKET_NAME}`)
  url.searchParams.set('list-type', '2')
  url.searchParams.set('prefix', prefix)
  url.searchParams.set('delimiter', '/')
  
  const res = await client.fetch(url.toString())
  if (!res.ok) return c.json({ error: 'S3 Error' }, 500)

  const xml = await res.text()
  const files: FileItem[] = []
  const folders: FileItem[] = []

  const prefixBlocks = xml.split('<CommonPrefixes>')
  for (let i = 1; i < prefixBlocks.length; i++) {
    const pMatch = prefixBlocks[i].match(/<Prefix>(.*?)<\/Prefix>/)
    if (pMatch && pMatch[1]) folders.push({ key: decodeXml(pMatch[1]), isFolder: true, size: 0, uploaded: '-' })
  }

  const contentBlocks = xml.split('<Contents>')
  for (let i = 1; i < contentBlocks.length; i++) {
    const block = contentBlocks[i];
    const keyMatch = block.match(/<Key>(.*?)<\/Key>/);
    const sizeMatch = block.match(/<Size>(.*?)<\/Size>/);
    const timeMatch = block.match(/<LastModified>(.*?)<\/LastModified>/);

    if (keyMatch) {
        const key = decodeXml(keyMatch[1]);
        if (key === prefix) continue; 
        const accessUrl = c.env.S3_PUBLIC_DOMAIN ? `${c.env.S3_PUBLIC_DOMAIN}/${key}` : `/api/file/${key}`
        files.push({
            key: key,
            isFolder: false,
            uploaded: timeMatch ? timeMatch[1] : new Date().toISOString(),
            size: sizeMatch ? parseInt(sizeMatch[1]) : 0,
            url: accessUrl
        })
    }
  }
  return c.json([...folders, ...files])
})

// === API 2: 上传文件  ===
api.put('/upload', async (c) => {
  let key = c.req.header('x-file-name')
  if (!key) return c.text('No filename provided', 400)
  if (key.startsWith('/')) key = key.substring(1);

  const client = getS3Client(c.env)
  const encodedKey = key.split('/').map(encodeURIComponent).join('/');
  const url = `${c.env.S3_ENDPOINT}/${c.env.S3_BUCKET_NAME}/${encodedKey}`
  
  // 1. 优先使用后端判断的 MIME 类型
  const mimeType = getMimeType(key);
  
  const res = await client.fetch(url, {
    method: 'PUT',
    headers: {
      'Content-Type': mimeType, // 强制写入正确的类型到 S3/R2
      'Content-Length': c.req.header('content-length') || '',
      'x-amz-acl': 'public-read'
    },
    body: c.req.raw.body
  })

  if (!res.ok) return c.json({ success: false, error: await res.text() }, 500)
  return c.json({ success: true })
})

// === API 3: 删除（单个兼容 + 批量，文件夹递归删除） ===
const removeKeys = async (client: AwsClient, env: Bindings, keys: string[]) => {
  const allKeys: string[] = []

  for (const key of keys) {
    if (!key) continue
    if (key.endsWith('/')) {
      try {
        allKeys.push(...(await listAllKeys(client, env, key)))
      } catch {
        return { failures: [key] }
      }
      allKeys.push(key) // 目录占位对象（如果存在）
    } else {
      allKeys.push(key)
    }
  }

  const unique = [...new Set(allKeys)]
  if (unique.length === 0) return { failures: [] as string[] }
  return { failures: await deleteObjects(client, env, unique) }
}

api.delete('/delete', async (c) => {
  const key = c.req.query('key')
  if (!key) return c.text('No key provided', 400)
  const client = getS3Client(c.env)
  const { failures } = await removeKeys(client, c.env, [key])
  if (failures.length) return c.json({ success: false, failures }, 500)
  return c.json({ success: true })
})

api.post('/delete', async (c) => {
  const body = await c.req.json<{ keys?: string[] }>()
  const keys = Array.isArray(body.keys) ? body.keys.filter(Boolean) : []
  if (keys.length === 0) return c.json({ success: false, error: 'No keys provided' }, 400)

  const client = getS3Client(c.env)
  const { failures } = await removeKeys(client, c.env, keys)
  if (failures.length) return c.json({ success: false, failures }, 500)
  return c.json({ success: true })
})

// === API 4: 重命名（文件 copy+delete，文件夹递归 copy+delete） ===
api.post('/rename', async (c) => {
  const body = await c.req.json<{ key?: string; newName?: string }>()
  const key = body.key
  const newName = (body.newName || '').trim()

  if (!key) return c.json({ success: false, error: '缺少 key' }, 400)
  if (!newName || newName.includes('/') || newName === '.' || newName === '..') {
    return c.json({ success: false, error: '名称不合法' }, 400)
  }

  const isFolder = key.endsWith('/')
  const parent = parentOf(key)
  const newKey = isFolder ? `${parent}${newName}/` : `${parent}${newName}`
  if (newKey === key) return c.json({ success: true, count: 0 })

  const client = getS3Client(c.env)
  try {
    if (isFolder) {
      const keys = await listAllKeys(client, c.env, key)
      if (keys.length === 0) return c.json({ success: false, error: '文件夹为空或不存在' }, 404)

      const failures: string[] = []
      await mapLimit(keys, 6, async (srcKey) => {
        try {
          await copyObject(client, c.env, srcKey, newKey + srcKey.slice(key.length))
        } catch {
          failures.push(srcKey)
        }
      })
      if (failures.length) return c.json({ success: false, error: '部分文件复制失败', failures }, 500)

      const deleteFailures = await deleteObjects(client, c.env, keys)
      if (deleteFailures.length) {
        return c.json({ success: false, error: '复制成功但旧文件删除失败', failures: deleteFailures }, 500)
      }
      return c.json({ success: true, count: keys.length })
    }

    await copyObject(client, c.env, key, newKey)
    await deleteObject(client, c.env, key)
    return c.json({ success: true, count: 1 })
  } catch (err) {
    return c.json({ success: false, error: (err as Error).message }, 500)
  }
})

// === API 5: 复制 ===
api.post('/copy', async (c) => {
  const body = await c.req.json<{ sources?: string[]; destPrefix?: string }>()
  const sources = Array.isArray(body.sources) ? body.sources.filter(Boolean) : []
  if (sources.length === 0) return c.json({ success: false, error: '缺少 sources' }, 400)

  const client = getS3Client(c.env)
  const outcome = await transferObjects(client, c.env, sources, body.destPrefix || '', false)
  const success = outcome.failures.length === 0
  return c.json({ success, ...outcome, error: success ? undefined : '部分文件复制失败' }, success ? 200 : 500)
})

// === API 6: 移动（copy + delete） ===
api.post('/move', async (c) => {
  const body = await c.req.json<{ sources?: string[]; destPrefix?: string }>()
  const sources = Array.isArray(body.sources) ? body.sources.filter(Boolean) : []
  if (sources.length === 0) return c.json({ success: false, error: '缺少 sources' }, 400)

  const client = getS3Client(c.env)
  const outcome = await transferObjects(client, c.env, sources, body.destPrefix || '', true)
  const success = outcome.failures.length === 0
  return c.json({ success, ...outcome, error: success ? undefined : '部分文件移动失败' }, success ? 200 : 500)
})

// === API 4: 代理下载/预览 ===
api.get('/file/:key{.+}', async (c) => {
  const key = c.req.param('key')
  const client = getS3Client(c.env)
  
  let cleanKey = key;
  if (cleanKey.startsWith('/')) cleanKey = cleanKey.substring(1);
  const encodedKey = cleanKey.split('/').map(encodeURIComponent).join('/');
  
  const url = `${c.env.S3_ENDPOINT}/${c.env.S3_BUCKET_NAME}/${encodedKey}`
  
  const range = c.req.header('range')
  const headers: Record<string, string> = {}
  if (range) headers['Range'] = range

  const res = await client.fetch(url, { method: 'GET', headers: headers })
  if (!res.ok) return c.text('Not Found', 404)

  const newHeaders = new Headers(res.headers)
  newHeaders.delete('x-amz-request-id')
  newHeaders.delete('x-amz-id-2')
  
  // 强制修正预览头
  const mimeType = getMimeType(cleanKey);
  newHeaders.set('Content-Type', mimeType);
  newHeaders.set('Content-Disposition', 'inline'); // 关键：允许在线播放
  newHeaders.set('Access-Control-Allow-Origin', '*')

  return new Response(res.body, { status: res.status, headers: newHeaders })
})

export const onRequest = handle(app)