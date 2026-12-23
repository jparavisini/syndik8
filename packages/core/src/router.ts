import { normalizeBasePath } from './config.js';

export type RouteParams = Record<string, string>;

export type RouteHandler<Env> = (
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  params: RouteParams,
) => Promise<Response> | Response;

interface CompiledRoute<Env> {
  method: string;
  segments: string[];
  handler: RouteHandler<Env>;
}

export class Router<Env> {
  private readonly basePath: string;
  private readonly routes: CompiledRoute<Env>[] = [];

  constructor(basePath?: string) {
    this.basePath = normalizeBasePath(basePath);
  }

  on(method: string, pattern: string, handler: RouteHandler<Env>): this {
    const normalized = pattern.startsWith('/') ? pattern : `/${pattern}`;
    const segments = splitSegments(normalized);
    this.routes.push({ method: method.toUpperCase(), segments, handler });
    return this;
  }

  get(pattern: string, handler: RouteHandler<Env>): this {
    return this.on('GET', pattern, handler);
  }

  post(pattern: string, handler: RouteHandler<Env>): this {
    return this.on('POST', pattern, handler);
  }

  patch(pattern: string, handler: RouteHandler<Env>): this {
    return this.on('PATCH', pattern, handler);
  }

  delete(pattern: string, handler: RouteHandler<Env>): this {
    return this.on('DELETE', pattern, handler);
  }

  async handle(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    let pathname = url.pathname;

    if (this.basePath) {
      if (pathname === this.basePath) {
        pathname = '/';
      } else if (pathname.startsWith(`${this.basePath}/`)) {
        pathname = pathname.slice(this.basePath.length);
      } else {
        return jsonError(404, 'Not found');
      }
    }

    const requestSegments = splitSegments(pathname);
    const method = request.method.toUpperCase();
    let pathMatched = false;

    for (const route of this.routes) {
      const params = matchSegments(route.segments, requestSegments);
      if (!params) continue;
      pathMatched = true;
      if (route.method === method) {
        return route.handler(request, env, ctx, params);
      }
    }

    if (pathMatched) {
      return jsonError(405, 'Method not allowed');
    }
    return jsonError(404, 'Not found');
  }
}

function splitSegments(pathname: string): string[] {
  return pathname.split('/').filter(Boolean);
}

function matchSegments(pattern: string[], actual: string[]): RouteParams | null {
  if (pattern.length !== actual.length) return null;
  const params: RouteParams = {};
  for (let i = 0; i < pattern.length; i++) {
    const p = pattern[i];
    const a = actual[i];
    if (p === undefined || a === undefined) {
      return null;
    }
    if (p.startsWith(':')) {
      params[p.slice(1)] = decodeURIComponent(a);
    } else if (p !== a) {
      return null;
    }
  }
  return params;
}

export function jsonResponse(body: unknown, status = 200, headers?: HeadersInit): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set('content-type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(body), { status, headers: responseHeaders });
}

export function jsonError(status: number, message: string): Response {
  return jsonResponse({ ok: false, error: message }, status);
}
