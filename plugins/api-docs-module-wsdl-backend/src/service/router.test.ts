import express from 'express';
import request from 'supertest';
import { mockServices } from '@backstage/backend-test-utils';
import { registerMswTestHooks } from '@backstage/test-utils';
import { rest } from 'msw';
import { setupServer } from 'msw/node';
import { NotAllowedError } from '@backstage/errors';
import { createRouter } from './router';

const wsdlWithImport = (
  schemaLocation: string,
) => `<?xml version="1.0" encoding="UTF-8"?>
<wsdl:definitions xmlns:wsdl="http://schemas.xmlsoap.org/wsdl/"
    xmlns:xsd="http://www.w3.org/2001/XMLSchema"
    xmlns:tns="http://example.com/address"
    targetNamespace="http://example.com/address">
  <wsdl:types>
    <xsd:schema targetNamespace="http://example.com/address">
      <xsd:import namespace="http://example.com/common" schemaLocation="${schemaLocation}"/>
    </xsd:schema>
  </wsdl:types>
</wsdl:definitions>`;

const addressSchema = `<?xml version="1.0" encoding="UTF-8"?>
<xsd:schema xmlns:xsd="http://www.w3.org/2001/XMLSchema"
    targetNamespace="http://example.com/common">
  <xsd:element name="OmpAddress" type="xsd:string"/>
</xsd:schema>`;

describe('router', () => {
  const server = setupServer();
  registerMswTestHooks(server);

  const logger = mockServices.logger.mock();
  const entityLogger = mockServices.logger.mock();
  logger.child.mockReturnValue(entityLogger);
  const discovery = mockServices.discovery.mock({
    getBaseUrl: jest.fn().mockResolvedValue('http://catalog.example.com/api'),
  });

  const refusingUrlReader = () =>
    mockServices.urlReader.mock({
      readUrl: jest
        .fn()
        .mockRejectedValue(new NotAllowedError('no integration')),
    });

  // SaxonJS logs every transformation to the console because of its logLevel.
  let consoleError: jest.SpyInstance;
  beforeEach(() => {
    consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    consoleError.mockRestore();
  });

  const convert = async (
    definition: string,
    annotations = {},
    urlReader = refusingUrlReader(),
  ) => {
    server.use(
      rest.all(/127\.0\.0\.1/, req => req.passthrough()),
      rest.get(
        'http://catalog.example.com/api/entities/by-name/api/default/wsdl-api',
        (_, res, ctx) =>
          res(
            ctx.json({
              kind: 'API',
              metadata: {
                name: 'wsdl-api',
                namespace: 'default',
                annotations,
              },
              spec: { type: 'wsdl', definition },
            }),
          ),
      ),
    );
    const router = await createRouter({
      logger,
      discovery,
      auth: mockServices.auth(),
      urlReader,
    });
    const response = await request(express().use(router)).get(
      '/v1/convert?entityRef=api:default/wsdl-api',
    );
    expect(consoleError).toHaveBeenCalledTimes(2);
    return response;
  };

  it('downloads a schema with an absolute location', async () => {
    const schema = jest.fn((_, res, ctx) => res(ctx.text(addressSchema)));
    server.use(rest.get('http://schemas.example.com/omp-address.xsd', schema));

    const response = await convert(
      wsdlWithImport('http://schemas.example.com/omp-address.xsd'),
    );

    expect(response.status).toBe(200);
    expect(schema).toHaveBeenCalledTimes(1);
    expect(response.text).toContain('OmpAddress');
  });

  it('resolves a relative schema location against the managed-by-location', async () => {
    const schema = jest.fn((_, res, ctx) => res(ctx.text(addressSchema)));
    server.use(
      rest.get(
        'http://git.example.com/repo/-/raw/main/omp-address.xsd',
        schema,
      ),
    );

    const response = await convert(wsdlWithImport('omp-address.xsd'), {
      'backstage.io/managed-by-location':
        'url:http://git.example.com/repo/-/raw/main/catalog-info.yaml',
    });

    expect(response.status).toBe(200);
    expect(schema).toHaveBeenCalledTimes(1);
    expect(response.text).toContain('OmpAddress');
  });

  it('reads a schema through the url reader', async () => {
    const readUrl = jest.fn().mockResolvedValue({
      buffer: async () => Buffer.from(addressSchema),
    });
    const urlReader = mockServices.urlReader.mock({ readUrl });

    const response = await convert(
      wsdlWithImport('omp-address.xsd'),
      {
        'backstage.io/managed-by-location':
          'url:https://git.example.com/group/repo/-/blob/develop/catalog-info.yaml',
      },
      urlReader,
    );

    expect(response.status).toBe(200);
    expect(readUrl).toHaveBeenCalledWith(
      'https://git.example.com/group/repo/-/blob/develop/omp-address.xsd',
    );
    expect(response.text).toContain('OmpAddress');
  });

  it('does not fetch a schema the url reader could not read', async () => {
    const urlReader = mockServices.urlReader.mock({
      readUrl: jest.fn().mockRejectedValue(new Error('not found')),
    });
    const schema = jest.fn((_, res, ctx) => res(ctx.text(addressSchema)));
    server.use(rest.get('http://schemas.example.com/omp-address.xsd', schema));

    const response = await convert(
      wsdlWithImport('http://schemas.example.com/omp-address.xsd'),
      {},
      urlReader,
    );

    expect(response.status).toBe(200);
    expect(schema).not.toHaveBeenCalled();
    expect(entityLogger.warn).toHaveBeenCalledWith(
      'Error downloading schema for http://schemas.example.com/omp-address.xsd',
    );
  });

  describe('wsdl definition url annotation', () => {
    const managedBy = {
      'backstage.io/managed-by-location':
        'url:http://git.example.com/repo/-/raw/main/catalog-info.yaml',
    };

    const convertWithSchemaAt = async (
      annotations: Record<string, string>,
      schemaUrl: string,
    ) => {
      const schema = jest.fn((_, res, ctx) => res(ctx.text(addressSchema)));
      server.use(rest.get(schemaUrl, schema));

      const response = await convert(wsdlWithImport('omp-address.xsd'), {
        ...managedBy,
        ...annotations,
      });

      expect(response.status).toBe(200);
      return schema;
    };

    it('resolves a relative path against the managed-by-location', async () => {
      const schema = await convertWithSchemaAt(
        { 'backstage.io/wsdl-definition-url': './src/wsdl/omp-address.wsdl' },
        'http://git.example.com/repo/-/raw/main/src/wsdl/omp-address.xsd',
      );
      expect(schema).toHaveBeenCalledTimes(1);
    });

    it('uses an absolute url as is', async () => {
      const schema = await convertWithSchemaAt(
        {
          'backstage.io/wsdl-definition-url':
            'http://other.example.com/wsdl/omp-address.wsdl',
        },
        'http://other.example.com/wsdl/omp-address.xsd',
      );
      expect(schema).toHaveBeenCalledTimes(1);
    });

    it('is ignored when absent', async () => {
      const schema = await convertWithSchemaAt(
        {},
        'http://git.example.com/repo/-/raw/main/omp-address.xsd',
      );
      expect(schema).toHaveBeenCalledTimes(1);
    });
  });

  it('resolves a relative location in a downloaded schema against that schema', async () => {
    const nested = `<?xml version="1.0" encoding="UTF-8"?>
<xsd:schema xmlns:xsd="http://www.w3.org/2001/XMLSchema"
    targetNamespace="http://example.com/nested">
  <xsd:element name="NestedElement" type="xsd:string"/>
</xsd:schema>`;
    const outer = addressSchema.replace(
      '<xsd:element',
      '<xsd:import namespace="http://example.com/nested" schemaLocation="../shared/nested.xsd"/><xsd:element',
    );
    server.use(
      rest.get(
        'http://git.example.com/repo/schemas/omp-address.xsd',
        (_, res, ctx) => res(ctx.text(outer)),
      ),
      rest.get('http://git.example.com/repo/shared/nested.xsd', (_, res, ctx) =>
        res(ctx.text(nested)),
      ),
    );

    const response = await convert(wsdlWithImport('schemas/omp-address.xsd'), {
      'backstage.io/managed-by-location':
        'url:http://git.example.com/repo/catalog-info.yaml',
    });

    expect(response.status).toBe(200);
    expect(response.text).toContain('NestedElement');
  });

  it('skips a relative schema location when the entity has no base location', async () => {
    const response = await convert(wsdlWithImport('../common/omp-address.xsd'));

    expect(response.status).toBe(200);
    expect(entityLogger.warn).toHaveBeenCalledWith(
      "Skipping ../common/omp-address.xsd as it can't be resolved to a URL",
    );
  });
});
