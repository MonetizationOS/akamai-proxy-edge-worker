import { afterEach, describe, expect, it, vi } from 'vitest'
import { responseProvider } from '../src/main'
import { loadEnv } from '../src/env'
import { httpRequest } from 'http-request'
import { createResponse } from 'create-response'
import {
    createMockRequest,
    getBodyText,
    getHeaderValue,
    getHeaderValues,
    mockHttpRequest,
    surfaceDecisionsResponse,
    testEnv,
} from './helpers'

vi.mock('../src/env', () => ({
    loadEnv: vi.fn().mockReturnValue({
        ORIGIN_URL: 'https://origin.example',
        SURFACE_SLUG: 'web',
        AUTHENTICATED_USER_JWT_COOKIE_NAME: 'jwt-cookie',
        ANONYMOUS_SESSION_COOKIE_NAME: 'anon-session',
        INJECT_SCRIPT_URL: 'https://example.com/web-components-latest.js',
        MONETIZATION_OS_HOST: 'https://api.monetizationos.com',
        MONETIZATION_OS_ENDPOINTS_PREFIX: '/mos-endpoints/',
        MONETIZATION_OS_NAMESPACES_PREFIX: '/mos-namespaces/',
        MONETIZATION_OS_API_PATH_PREFIX: '/mos-api',
        MONETIZATION_OS_SECRET_KEY: 'sk_test_123_key.payload',
        SURFACE_DECISIONS_IGNORE_PATHS: '',
        SURFACE_DECISIONS_COOKIES: '',
    }),
}))

vi.mock('create-response', async (importOriginal) => {
    const actual = await importOriginal<typeof import('create-response')>()
    return { createResponse: vi.fn(actual.createResponse) }
})

describe('MonetizationOS Proxy', () => {
    afterEach(() => {
        vi.clearAllMocks()
    })

    it('streams binary origin assets without text decoding', async () => {
        const binary = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
        const bodyStream = new ReadableStream({
            start(controller) {
                controller.enqueue(binary)
                controller.close()
            },
        })
        vi.mocked(httpRequest).mockResolvedValue({
            status: 200,
            body: bodyStream,
            getHeader: (name: string) => (name.toLowerCase() === 'content-type' ? ['image/png'] : null),
            getHeaders: () => ({ 'Content-Type': ['image/png'] }),
            text: async () => {
                throw new Error('text() should not be called for binary responses')
            },
            json: async () => {
                throw new Error('json() should not be called for binary responses')
            },
        })

        const req = createMockRequest({ path: '/image.png' })
        const res = await responseProvider(req)
        expect(res.status).toBe(200)
        expect(typeof res.body).not.toBe('string')
        expect(res.body).toBe(bodyStream)
    })

    it('streams HTML served with a mixed-case Content-Type', async () => {
        mockHttpRequest({ contentType: 'Text/HTML' })

        const res = await responseProvider(createMockRequest())
        expect(res.status).toBe(200)
        expect(typeof res.body).not.toBe('string')
        expect(await getBodyText(res.body)).toContain('<h1>Test</h1>')
    })

    it('returns a 500 when converting the response fails', async () => {
        mockHttpRequest()
        vi.mocked(createResponse).mockImplementationOnce(() => {
            throw new Error('body too large')
        })

        const res = await responseProvider(createMockRequest())
        expect(res.status).toBe(500)
        expect(res.body).toBe('Error: body too large')
    })

    it('proxies GET JSON requests', async () => {
        mockHttpRequest({ responseBody: { success: true } })

        const req = createMockRequest({ path: '/hello/world', query: 'x=1&y=two' })
        const res = await responseProvider(req)
        expect(res.status).toBe(200)
        const body = typeof res.body === 'string' ? res.body : await getBodyText(res.body)
        expect(JSON.parse(body).success).toBe(true)
    })

    it('routes origin subrequests through the parent property with relative URLs', async () => {
        mockHttpRequest({ responseBody: { success: true } })

        const req = createMockRequest({ path: '/hello/world', query: 'x=1&y=two' })
        await responseProvider(req)

        expect(vi.mocked(httpRequest).mock.calls[0]?.[0]).toBe('/hello/world?x=1&y=two')
    })

    it('does not forward host or debug pragma headers on origin subrequests', async () => {
        mockHttpRequest({ responseBody: { success: true } })

        const req = createMockRequest({
            path: '/',
            headers: {
                host: ['akamai.wingdemo.dev'],
                pragma: ['akamai-x-ew-debug-rp, akamai-x-ew-debug-subs'],
                accept: ['text/html'],
            },
        })
        await responseProvider(req)

        const options = vi.mocked(httpRequest).mock.calls[0]?.[1] as { headers?: Record<string, string[]> }
        expect(options?.headers?.host).toBeUndefined()
        expect(options?.headers?.pragma).toBeUndefined()
        expect(options?.headers?.accept).toEqual(['text/html'])
    })

    it('sends the viewer host and protocol to the origin as X-Forwarded headers', async () => {
        mockHttpRequest({ responseBody: { success: true } })

        await responseProvider(createMockRequest({ scheme: 'http', host: 'news.example' }))

        const options = vi.mocked(httpRequest).mock.calls[0]?.[1] as { headers?: Record<string, string[]> }
        expect(options?.headers?.['x-forwarded-host']).toEqual(['news.example'])
        expect(options?.headers?.['x-forwarded-proto']).toEqual(['http'])
    })

    it('proxies POST requests with body', async () => {
        mockHttpRequest({ responseBody: { success: true } })

        const req = createMockRequest({ path: '/api/submit', method: 'POST', body: 'payload-123' })
        const res = await responseProvider(req)
        expect(res.status).toBe(200)
        const body = typeof res.body === 'string' ? res.body : await getBodyText(res.body)
        expect(JSON.parse(body).success).toBe(true)
    })

    it('proxies mos API requests', async () => {
        mockHttpRequest()

        const req = createMockRequest({ path: '/mos-endpoints/custom-endpoint' })
        const res = await responseProvider(req)
        expect(res.status).toBe(200)
        const text = typeof res.body === 'string' ? res.body : await getBodyText(res.body)
        expect(text).toBe('response')
        expect(
            vi.mocked(httpRequest).mock.calls.some(([url]: [string]) => String(url).startsWith('/mos-api/api/v1/envs/')),
        ).toBe(
            true,
        )
    })

    it('proxies app endpoint requests under PMUSER_MOS_NAMESPACES_PREFIX to the app namespace', async () => {
        vi.mocked(loadEnv).mockReturnValueOnce({ ...testEnv, MONETIZATION_OS_NAMESPACES_PREFIX: '/apps/' })
        mockHttpRequest()

        const res = await responseProvider(createMockRequest({ path: '/apps/app_1/endpoints/hello' }))

        expect(await getBodyText(res.body)).toBe('response')
        expect(vi.mocked(httpRequest).mock.calls.map(([url]) => url)).toContain(
            '/mos-api/api/v1/envs/test_123/namespaces/app_1/endpoints/hello',
        )
    })

    it('sends the public API key and request context with custom endpoint requests', async () => {
        mockHttpRequest()

        await responseProvider(createMockRequest({ path: '/mos-endpoints/custom-endpoint' }))

        const endpointCall = vi.mocked(httpRequest).mock.calls.find(([url]) =>
            String(url).startsWith('/mos-api/api/v1/envs/'),
        )
        const headers = (endpointCall?.[1] as { headers: Record<string, string[]> }).headers
        expect(headers['x-mos-key']).toEqual(['PublicBearer sk_test_123_key.payload'])
        expect(JSON.parse(headers['x-mos-endpoint-request-context']![0]!)).toMatchObject({
            identity: expect.any(Object),
            clientMetadata: { akamai: { host: 'https://test.example' } },
        })
    })

    it('authenticates /mos-api routes to MonetizationOS with the public API key', async () => {
        mockHttpRequest()

        await responseProvider(
            createMockRequest({ path: '/mos-api/access-checks', method: 'POST', body: '{"resource":"r1"}' }),
        )

        const apiCall = vi.mocked(httpRequest).mock.calls.find(([url]) => url === '/mos-api/api/v1/access-checks')
        const options = apiCall?.[1] as { headers: Record<string, string[]>; body: string }
        expect(options.headers.authorization).toEqual(['PublicBearer sk_test_123_key.payload'])
        expect(JSON.parse(options.body)).toMatchObject({ resource: 'r1' })
    })

    it('fetch surface decisions for HTML responses', async () => {
        mockHttpRequest()

        const req = createMockRequest()
        const res = await responseProvider(req)
        expect(res.status).toBe(200)
    })

    it('forwards matching cookies to surface decisions when SURFACE_DECISIONS_COOKIES is set', async () => {
        vi.mocked(loadEnv).mockReturnValueOnce({
            ...testEnv,
            SURFACE_DECISIONS_COOKIES: '^jwt-cookie$, ^theme$',
        })
        mockHttpRequest({
            responseHeaders: { 'Set-Cookie': ['theme=from-origin; Path=/'] },
        })

        const req = createMockRequest({
            headers: { cookie: ['jwt-cookie=request-jwt; theme=old; ignored=1'] },
        })
        await responseProvider(req)

        const decisionsCall = vi.mocked(httpRequest).mock.calls.find(([url]) =>
            String(url).includes('/api/v1/surface-decisions'),
        )
        expect(decisionsCall).toBeDefined()
        const options = decisionsCall![1] as { body?: string }
        const body = JSON.parse(options.body!)
        expect(body.http.cookies).toEqual({
            'jwt-cookie': 'request-jwt',
            theme: 'from-origin',
        })
    })

    it('sends the Akamai client IP to surface decisions', async () => {
        mockHttpRequest()

        await responseProvider(createMockRequest({ clientIp: '203.0.113.7' }))

        const decisionsCall = vi.mocked(httpRequest).mock.calls.find(([url]) =>
            String(url).includes('/api/v1/surface-decisions'),
        )
        expect(decisionsCall).toBeDefined()
        const options = decisionsCall![1] as { body?: string }
        expect(JSON.parse(options.body!).http.clientIP).toBe('203.0.113.7')
    })

    it('preserves 404 origin HTTP status code for HTML responses', async () => {
        mockHttpRequest({
            status: 404,
            responseBody: '<html><body>Not Found</body></html>',
        })

        const req = createMockRequest({ path: '/missing-page.html' })
        const res = await responseProvider(req)
        expect(res.status).toBe(404)
    })

    it('does not duplicate anonymous cookie if origin already sets it', async () => {
        const originSetCookieValue = `${testEnv.ANONYMOUS_SESSION_COOKIE_NAME}=test`
        mockHttpRequest({
            responseHeaders: { 'Set-Cookie': [originSetCookieValue] },
        })

        const req = createMockRequest()
        const res = await responseProvider(req)
        const setCookies = getHeaderValues(res.headers, 'set-cookie')
        expect(setCookies.length).toBe(1)
        expect(setCookies[0]).toBe(originSetCookieValue)
    })

    it('keeps a new visitor\'s anonymous cookie as its own Set-Cookie when a workflow replaces the cookies', async () => {
        mockHttpRequest({
            responseHeaders: { 'Set-Cookie': ['theme=from-origin; Path=/'] },
            surfaceDecisions: {
                ...surfaceDecisionsResponse,
                surfaceBehavior: { http: { headers: { 'Content-Type': 'text/html' }, cookies: ['paywall=1; Path=/'] } },
            },
        })

        const res = await responseProvider(createMockRequest())

        expect(getHeaderValues(res.headers, 'set-cookie')).toEqual([
            'paywall=1; Path=/',
            'anon-session=id; Path=/; Max-Age=31536000; Secure; SameSite=Lax',
        ])
    })

    it('rewrites origin header links', async () => {
        mockHttpRequest({
            responseHeaders: { Location: ['https://origin.example/redirect'] },
        })

        const req = createMockRequest()
        const res = await responseProvider(req)
        expect(res.status).toBe(200)
        expect(getHeaderValue(res.headers, 'location')).toBe('https://test.example/redirect')
    })

    it.each([
        {
            name: 'absolute https links',
            body: '<body><a href="https://origin.example/a">A</a></body>',
            includes: ['https://test.example/a'],
            excludes: ['https://origin.example/a'],
        },
        {
            name: 'absolute http links',
            body: '<body><img src="http://origin.example/img.png"></body>',
            includes: ['https://test.example/img.png'],
            excludes: ['http://origin.example/img.png'],
        },
        {
            name: 'protocol-relative links',
            body: '<body><link rel="stylesheet" href="//origin.example/styles.css"></body>',
            includes: ['https://test.example/styles.css'],
            excludes: ['//origin.example/styles.css'],
        },
        {
            name: 'multiple occurrences and other domains untouched',
            body: `<body>
                <a href="https://origin.example/x">X</a>
                <a href="//origin.example/x2">X2</a>
                <a href="https://other.example/y">Y</a>
                </body>`,
            includes: ['https://test.example/x', 'https://test.example/x2', 'https://other.example/y'],
            excludes: ['https://origin.example/x', '//origin.example/x2'],
        },
    ])('rewrites origin body links - $name', async ({ body, includes, excludes }) => {
        mockHttpRequest({ responseBody: body })

        const req = createMockRequest()
        const res = await responseProvider(req)
        expect(res.status).toBe(200)
        const text = await getBodyText(res.body)
        includes.forEach((s) => expect(text).toContain(s))
        excludes.forEach((s) => expect(text).not.toContain(s))
    })

    it('streams origin link rewriting through the polyfilled TextDecoder', async () => {
        // EdgeWorkers has no global TextDecoder, so the core's streaming decode runs on the polyfill
        mockHttpRequest({
            responseBody: '<html><head></head><body><a href="https://origin.example/café">Café 🌍</a></body></html>',
        })

        const res = await responseProvider(createMockRequest())
        const text = await getBodyText(res.body)

        expect(res.status).toBe(200)
        expect(text).toContain('<a href="https://test.example/café">Café 🌍</a>')
    })

    it.each([
        {
            name: 'body string',
            http: { body: 'DENIED' },
            assert: async (res: Awaited<ReturnType<typeof responseProvider>>) => {
                expect(res.status).toBe(200)
                const text = res.body ? await getBodyText(res.body) : ''
                expect(text).toBe('DENIED')
            },
        },
        {
            name: 'body null',
            http: { body: null },
            assert: async (res: Awaited<ReturnType<typeof responseProvider>>) => {
                expect(res.status).toBe(200)
                const text = res.body ? await getBodyText(res.body) : ''
                expect(text).toBe('')
            },
        },
        {
            name: 'set headers + cookies + status (replace)',
            http: {
                headers: { 'Content-Type': 'text/plain', 'X-Custom': '123' },
                cookies: ['session=123; Path=/', 'delicious=cookies; Path=/'],
                status: 201,
                body: 'OK',
            },
            assert: async (res: Awaited<ReturnType<typeof responseProvider>>) => {
                expect(res.status).toBe(201)
                expect(getHeaderValue(res.headers, 'content-type')).toBe('text/plain')
                expect(getHeaderValue(res.headers, 'x-custom')).toBe('123')
                const setCookies = getHeaderValues(res.headers, 'set-cookie')
                expect(setCookies).toContain('session=123; Path=/')
                expect(setCookies).toContain('delicious=cookies; Path=/')
                const text = res.body ? await getBodyText(res.body) : ''
                expect(text).toBe('OK')
            },
        },
        {
            name: 'addHeaders (modify)',
            http: { addHeaders: [{ name: 'X-Added', value: '42' }] },
            assert: async (res: Awaited<ReturnType<typeof responseProvider>>) => {
                expect(getHeaderValue(res.headers, 'x-added')).toBe('42')
                expect(getHeaderValue(res.headers, 'content-type')).toBe('text/html')
                expect(res.status).toBe(200)
                const text = await getBodyText(res.body)
                expect(text).toContain('<h1>Test</h1>')
            },
        },
        {
            name: 'removeHeaders (modify)',
            http: { removeHeaders: ['Content-Type'] },
            assert: async (res: Awaited<ReturnType<typeof responseProvider>>) => {
                expect(getHeaderValue(res.headers, 'content-type')).toBeNull()
                expect(res.status).toBe(200)
                const text = await getBodyText(res.body)
                expect(text).toContain('<h1>Test</h1>')
            },
        },
        {
            name: 'addCookies (modify)',
            http: { addCookies: ['c=3; Path=/', 'd=4; Path=/'] },
            assert: async (res: Awaited<ReturnType<typeof responseProvider>>) => {
                const setCookies = getHeaderValues(res.headers, 'set-cookie')
                expect(setCookies).toContain('c=3; Path=/')
                expect(setCookies).toContain('d=4; Path=/')
                expect(res.status).toBe(200)
                const text = await getBodyText(res.body)
                expect(text).toContain('<h1>Test</h1>')
            },
        },
        {
            name: 'status (modify)',
            http: { status: 418 },
            assert: async (res: Awaited<ReturnType<typeof responseProvider>>) => {
                expect(res.status).toBe(418)
                const text = await getBodyText(res.body)
                expect(text).toContain('<h1>Test</h1>')
            },
        },
    ])('applies surfaceBehavior http modifications - $name', async ({ http, assert }) => {
        mockHttpRequest({
            surfaceDecisions: {
                ...surfaceDecisionsResponse,
                surfaceBehavior: { http },
                componentsSkipped: http.body !== undefined,
            },
        })

        const req = createMockRequest()
        const res = await responseProvider(req)
        await assert(res)
    })
})
