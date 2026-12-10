import express from 'express';
import Router from 'express-promise-router';
import fetch from 'cross-fetch';
import { CatalogClient } from '@backstage/catalog-client';
import {
  ANNOTATION_LOCATION,
  ApiEntity,
  parseLocationRef,
} from '@backstage/catalog-model';
// @ts-ignore
import SaxonJS from 'saxon-js';
import styleSheet from '../stylesheet.sef.json';
import {
  AuthService,
  DiscoveryService,
  LoggerService,
  UrlReaderService,
} from '@backstage/backend-plugin-api';
import { NotAllowedError } from '@backstage/errors';

const errorSchema = `<?xml version="1.0" encoding="UTF-8"?><Error>Could not download external schema!</Error>`;

export const ANNOTATION_WSDL_DEFINITION_URL =
  'backstage.io/wsdl-definition-url';

const downloadExternalSchema = async (
  uri: string,
  logger: LoggerService,
  urlReader: UrlReaderService,
) => {
  try {
    try {
      const response = await urlReader.readUrl(uri);
      return (await response.buffer()).toString();
    } catch (error) {
      // Hosts without an integration are public, so plain fetch is enough.
      if (!(error instanceof NotAllowedError)) {
        throw error;
      }
    }
    const value = await fetch(uri);
    return await value.text();
  } catch {
    logger.warn(`Error downloading schema for ${uri}`);
    return errorSchema;
  }
};

// Do to a bug in SaxonJS we have to remove the port else the
// document can't be found by the URL in the documentPool.
const removePort = (uri: string) => {
  const url = new URL(uri);
  if (
    (url.protocol.toLowerCase() === 'https' &&
      url.port.toLowerCase() === '443') ||
    (url.protocol.toLowerCase() === 'http' && url.port.toLowerCase() === '80')
  ) {
    url.port = '';
  }
  return url.toString();
};

// The stylesheet resolves locations against its own base URI, so relative ones
// are replaced by absolute ones that match the keys of the documentPool.
const UNRESOLVED_LOCATION = 'urn:wsdl-viewer:unresolved-location';

const getManagedByUrl = (entity: ApiEntity) => {
  const location = entity.metadata.annotations?.[ANNOTATION_LOCATION];
  if (!location) {
    return undefined;
  }
  const { type, target } = parseLocationRef(location);
  return type === 'url' ? target : undefined;
};

// The definition may live in a subdirectory of the file that registers the entity.
const getBaseUrl = (entity: ApiEntity) => {
  const managedByUrl = getManagedByUrl(entity);
  const definitionUrl =
    entity.metadata.annotations?.[ANNOTATION_WSDL_DEFINITION_URL];
  if (!definitionUrl) {
    return managedByUrl;
  }
  try {
    return new URL(definitionUrl, managedByUrl).toString();
  } catch {
    return managedByUrl;
  }
};

const resolveLocation = (
  location: string,
  baseUrl: string | undefined,
  logger: LoggerService,
) => {
  try {
    return removePort(new URL(location, baseUrl).toString());
  } catch {
    logger.warn(`Skipping ${location} as it can't be resolved to a URL`);
    return UNRESOLVED_LOCATION;
  }
};

const replaceLocation = (xml: string, from: string, to: string) =>
  xml.replace(
    new RegExp(
      `(location=)(["'])${from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\2`,
      'gi',
    ),
    (_, attribute, quote) => `${attribute}${quote}${to}${quote}`,
  );

// Returns the document with all locations made absolute, imported documents are added to the pool.
const recursiveDocumentPoolDownload = async (
  xml: string,
  baseUrl: string | undefined,
  logger: LoggerService,
  urlReader: UrlReaderService,
  documentPool: { [name: string]: string } = {},
) => {
  const saxonDocument = await SaxonJS.getResource({ text: xml, type: 'xml' });
  const schemaURIs: Array<{ value: string }> =
    SaxonJS.XPath.evaluate(
      "//*[local-name() = 'import'][@location]/@location|//*[@schemaLocation]/@schemaLocation",
      saxonDocument,
      { resultForm: 'array' },
    ) || [];

  let absoluteXml = xml;
  const schemaUrls = new Set<string>();
  schemaURIs.forEach(({ value }) => {
    const schemaUrl = resolveLocation(value, baseUrl, logger);
    absoluteXml = replaceLocation(absoluteXml, value, schemaUrl);
    schemaUrls.add(schemaUrl);
  });

  if (schemaUrls.delete(UNRESOLVED_LOCATION)) {
    documentPool[UNRESOLVED_LOCATION] = await SaxonJS.getResource({
      text: errorSchema,
      type: 'xml',
    });
  }

  await Promise.all(
    [...schemaUrls].map(async schemaUrl => {
      const schemaXml = await recursiveDocumentPoolDownload(
        await downloadExternalSchema(schemaUrl, logger, urlReader),
        schemaUrl,
        logger,
        urlReader,
        documentPool,
      );
      documentPool[schemaUrl] = await SaxonJS.getResource({
        text: schemaXml,
        type: 'xml',
      });
    }),
  );

  return absoluteXml;
};

const wsdlToHtml = async (
  xml: string,
  baseUrl: string | undefined,
  logger: LoggerService,
  urlReader: UrlReaderService,
) => {
  const documentPool: { [name: string]: string } = {};
  const absoluteXml = await recursiveDocumentPoolDownload(
    xml,
    baseUrl,
    logger,
    urlReader,
    documentPool,
  );

  const schemaURIs = Object.keys(documentPool);
  if (schemaURIs.length > 0) {
    logger.info(
      `Downloading external schemas as found ${schemaURIs.length} external schemas.`,
    );
    logger.info(`External schemas ${schemaURIs.join(', ')}`);
  } else {
    logger.info('No external schema found');
  }

  logger.info('Transforming wsdl document');

  return SaxonJS.transform(
    {
      stylesheetText: JSON.stringify(styleSheet),
      sourceText: absoluteXml,
      sourceBaseURI: 'https://backstage.io', // Needs to be set to anything
      documentPool: documentPool,
      destination: 'serialized',
      logLevel: 10,
    },
    'async',
  ).then((output: { principalResult: string }) => output.principalResult);
};

export interface RouterOptions {
  logger: LoggerService;
  discovery: DiscoveryService;
  auth: AuthService;
  urlReader: UrlReaderService;
}

/** @public */
export async function createRouter(
  options: RouterOptions,
): Promise<express.Router> {
  const { logger, discovery, auth, urlReader } = options;

  const catalogClient = new CatalogClient({ discoveryApi: discovery });

  const router = Router();
  router.use(express.text());

  router.get('/health', (_, response) => {
    response.json({ status: 'ok' });
  });

  router.get('/v1/convert', async (req, res) => {
    const { token } = await auth.getPluginRequestToken({
      onBehalfOf: await auth.getOwnServiceCredentials(),
      targetPluginId: 'catalog',
    });
    const entityRef = req.query.entityRef as string;
    const entityLogger = logger.child({ entity: entityRef });
    const apiEntity = (await catalogClient.getEntityByRef(entityRef, {
      token,
    })) as ApiEntity;
    const result = await wsdlToHtml(
      apiEntity.spec.definition,
      getBaseUrl(apiEntity),
      entityLogger,
      urlReader,
    );
    res.send(result);
  });

  return router;
}
