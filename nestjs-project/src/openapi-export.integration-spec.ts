import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportSpec } from './openapi-export';

describe('exportSpec (integration)', () => {
  let outputPath: string;
  let document: Record<string, unknown>;

  beforeAll(async () => {
    outputPath = join(tmpdir(), `openapi-test-${Date.now()}.json`);
    await exportSpec(outputPath);
    document = JSON.parse(readFileSync(outputPath, 'utf-8')) as Record<
      string,
      unknown
    >;
  }, 30_000);

  it('exports a valid OpenAPI 3.x document', () => {
    expect(document.openapi).toMatch(/^3\./);
  });

  it('sets info.title to "StreamTube API"', () => {
    const info = document.info as Record<string, unknown>;
    expect(info.title).toBe('StreamTube API');
  });

  it('sets info.version to "1.0"', () => {
    const info = document.info as Record<string, unknown>;
    expect(info.version).toBe('1.0');
  });

  it('includes access-token Bearer security scheme', () => {
    const components = document.components as Record<string, unknown>;
    const schemes = components.securitySchemes as Record<
      string,
      Record<string, unknown>
    >;
    expect(schemes['access-token']).toMatchObject({
      type: 'http',
      scheme: 'bearer',
      bearerFormat: 'JWT',
    });
  });

  it('includes non-empty components.schemas from DTO inference', () => {
    const components = document.components as Record<string, unknown>;
    const schemas = components.schemas as Record<string, unknown>;
    expect(Object.keys(schemas).length).toBeGreaterThan(0);
  });

  it('includes ApiErrorEnvelope schema with expected properties', () => {
    const components = document.components as Record<string, unknown>;
    const schemas = components.schemas as Record<
      string,
      Record<string, unknown>
    >;
    expect(schemas['ApiErrorEnvelope']).toBeDefined();
    const props = schemas['ApiErrorEnvelope'].properties as Record<
      string,
      unknown
    >;
    expect(props).toHaveProperty('statusCode');
    expect(props).toHaveProperty('error');
    expect(props).toHaveProperty('message');
    expect(props).toHaveProperty('code');
  });

  it('has at least one path with a 401 response referencing ApiErrorEnvelope', () => {
    const paths = document.paths as Record<
      string,
      Record<string, Record<string, unknown>>
    >;
    const apiErrorRef = '#/components/schemas/ApiErrorEnvelope';

    const hasRef = Object.values(paths).some((methods) =>
      Object.values(methods).some((operation) => {
        const responses = operation.responses as Record<
          string,
          Record<string, unknown>
        >;
        const r401 = responses?.['401'];
        if (!r401) return false;
        const content = r401.content as Record<string, Record<string, unknown>>;
        const jsonContent = content?.['application/json'];
        const schema = jsonContent?.schema as Record<string, unknown>;
        return schema?.['$ref'] === apiErrorRef;
      }),
    );

    expect(hasRef).toBe(true);
  });

  it('protected auth endpoints include access-token security requirement', () => {
    const paths = document.paths as Record<
      string,
      Record<string, Record<string, unknown>>
    >;
    const protectedPaths = [
      { path: '/auth/logout', method: 'post' },
      { path: '/auth/me', method: 'get' },
    ];

    for (const { path, method } of protectedPaths) {
      const operation = paths[path]?.[method];
      expect(operation).toBeDefined();
      const security = operation?.security as Array<Record<string, unknown>>;
      expect(security).toBeDefined();
      expect(security.some((req) => 'access-token' in req)).toBe(true);
    }
  });

  describe('/videos contract', () => {
    type Operation = {
      summary?: string;
      security?: Array<Record<string, unknown>>;
      responses: Record<
        string,
        { content?: Record<string, { schema?: { $ref?: string } }> }
      >;
    };
    const apiErrorRef = '#/components/schemas/ApiErrorEnvelope';

    // Paths and statuses from § API Contracts of phase-03-videos.
    const videoOperations: Array<[string, string, string[]]> = [
      ['post', '/videos', ['201', '400', '401', '415', '422']],
      [
        'post',
        '/videos/{id}/upload/part-urls',
        ['200', '400', '401', '404', '409', '422'],
      ],
      ['get', '/videos/{id}/upload/parts', ['200', '400', '401', '404', '409']],
      [
        'post',
        '/videos/{id}/upload/complete',
        ['202', '400', '401', '404', '409', '422'],
      ],
      ['delete', '/videos/{id}/upload', ['204', '400', '401', '404', '409']],
      ['get', '/videos/{slug}', ['200', '400', '401', '404']],
      ['get', '/videos/{slug}/stream', ['200', '400', '401', '404', '409']],
      ['get', '/videos/{slug}/download', ['200', '400', '401', '404', '409']],
    ];

    const operationOf = (method: string, path: string): Operation | undefined =>
      (document.paths as Record<string, Record<string, Operation>>)[path]?.[
        method
      ];

    it('documents exactly the 8 video operations', () => {
      const paths = document.paths as Record<string, Record<string, unknown>>;
      const documented = Object.entries(paths)
        .filter(([path]) => path.startsWith('/videos'))
        .flatMap(([path, methods]) =>
          Object.keys(methods).map((method) => `${method} ${path}`),
        );

      expect(documented.sort()).toEqual(
        videoOperations.map(([method, path]) => `${method} ${path}`).sort(),
      );
    });

    it.each(videoOperations)(
      '%s %s lists the contract statuses, a summary and the bearer requirement',
      (method, path, statuses) => {
        const operation = operationOf(method, path)!;

        expect(Object.keys(operation.responses).sort()).toEqual(
          [...statuses].sort(),
        );
        expect(operation.summary?.length).toBeGreaterThan(0);
        expect(operation.security?.some((req) => 'access-token' in req)).toBe(
          true,
        );
      },
    );

    it.each(videoOperations)(
      '%s %s describes every error status with the error envelope',
      (method, path, statuses) => {
        const operation = operationOf(method, path)!;

        for (const status of statuses.filter((s) => Number(s) >= 400)) {
          expect(
            operation.responses[status].content?.['application/json']?.schema
              ?.$ref,
          ).toBe(apiErrorRef);
        }
      },
    );
  });

  it('all auth endpoints have a non-empty summary', () => {
    const paths = document.paths as Record<
      string,
      Record<string, Record<string, unknown>>
    >;
    const authPaths = Object.entries(paths).filter(([p]) =>
      p.startsWith('/auth/'),
    );

    expect(authPaths.length).toBeGreaterThan(0);

    for (const [, methods] of authPaths) {
      for (const operation of Object.values(methods)) {
        expect(typeof operation.summary).toBe('string');
        expect((operation.summary as string).length).toBeGreaterThan(0);
      }
    }
  });
});
