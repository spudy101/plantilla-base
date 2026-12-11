// src/shared/infra/push-sender.test.ts
//
// SnsPushSender — adaptador de AWS SNS del puerto PushSender. Acá se prueba la receta del
// proveedor, que antes estaba mezclada en el test del service: el ciclo de vida del platform
// endpoint (crear, leer atributos, rehabilitar solo si algo difiere, reutilizar el endpoint que ya
// tenía el token de otro usuario), el payload por plataforma del publish y la baja del endpoint.
// callProvider se mockea ejecutando la llamada, así se puede assertar el comando que recibe SNS.

const mockSend = jest.fn();

jest.mock('@aws-sdk/client-sns', () => ({
  SNSClient: jest.fn().mockImplementation(() => ({ send: mockSend })),
  CreatePlatformEndpointCommand: class {
    constructor(readonly input: unknown) {}
  },
  DeleteEndpointCommand: class {
    constructor(readonly input: unknown) {}
  },
  GetEndpointAttributesCommand: class {
    constructor(readonly input: unknown) {}
  },
  SetEndpointAttributesCommand: class {
    constructor(readonly input: unknown) {}
  },
  PublishCommand: class {
    constructor(readonly input: unknown) {}
  }
}));

jest.mock('./provider-call.util', () => ({
  callProvider: jest.fn(),
  AWS_CLIENT_OPTIONS: { maxAttempts: 1 }
}));

jest.mock('../observability/logger.util', () => ({
  logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn() }
}));

jest.mock('../constants', () => ({
  aws: { region: 'us-east-1', accessKeyId: 'ak', secretAccessKey: 'sk' },
  notifications: { sns: { platformArnIos: 'arn:aws:sns:ios', platformArnAndroid: 'arn:aws:sns:android' } }
}));

import { mocked } from 'tests/helpers/mock';
import * as providerCallModule from './provider-call.util';
const callProvider = mocked(providerCallModule.callProvider);
import pushSenderModule from './push-sender';
const { SnsPushSender } = pushSenderModule;

const ENDPOINT_ARN = 'arn:aws:sns:endpoint:1';

/** Comandos que recibió SNS, en orden, con el `input` de cada uno. */
const sentCommands = () => mockSend.mock.calls.map(([command]) => command as { input: Record<string, unknown> });

describe('SnsPushSender', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // callProvider ejecuta la llamada (su breaker/reintentos se prueban en provider-call.util.test).
    callProvider.mockImplementation((_meta: unknown, fn: (signal: AbortSignal) => unknown) => fn(new AbortController().signal));
  });

  describe('supportsPlatform', () => {
    it('acepta las plataformas con platform application configurada, sin importar mayúsculas', () => {
      const sender = new SnsPushSender({ client: { send: mockSend } });

      expect(sender.supportsPlatform('iOS')).toBe(true);
      expect(sender.supportsPlatform('android')).toBe(true);
      expect(sender.supportsPlatform('windows')).toBe(false);
    });
  });

  describe('registerDevice', () => {
    /** Respuesta por operación; attrs = lo que devuelve GetEndpointAttributes. */
    const snsResponds = (attrs: Record<string, string>, create: () => unknown = () => ({ EndpointArn: ENDPOINT_ARN })) =>
      mockSend.mockImplementation(async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
        const { name } = command.constructor;
        if (name === 'CreatePlatformEndpointCommand') return create();
        if (name === 'GetEndpointAttributesCommand') return { Attributes: attrs };
        return {};
      });

    it('crea el endpoint y, si ya está habilitado con los mismos datos, no lo vuelve a escribir', async () => {
      snsResponds({ Enabled: 'true', Token: 'tok', CustomUserData: 'u-1' });
      const sender = new SnsPushSender({ client: { send: mockSend } });

      const ref = await sender.registerDevice({ deviceToken: 'tok', platform: 'iOS', userId: 'u-1' });

      expect(ref).toBe(ENDPOINT_ARN);
      expect(sentCommands().map(c => c.constructor.name)).toEqual([
        'CreatePlatformEndpointCommand',
        'GetEndpointAttributesCommand'
      ]);
      expect(sentCommands()[0]!.input).toEqual({
        PlatformApplicationArn: 'arn:aws:sns:ios',
        Token: 'tok',
        CustomUserData: 'u-1'
      });
    });

    it('rehabilita el endpoint que SNS dejó deshabilitado (EndpointDisabled)', async () => {
      snsResponds({ Enabled: 'false', Token: 'tok', CustomUserData: 'u-1' });
      const sender = new SnsPushSender({ client: { send: mockSend } });

      await expect(sender.registerDevice({ deviceToken: 'tok', platform: 'android', userId: 'u-1' })).resolves.toBe(ENDPOINT_ARN);

      const set = sentCommands().find(c => c.constructor.name === 'SetEndpointAttributesCommand');
      expect(set!.input).toEqual({
        EndpointArn: ENDPOINT_ARN,
        Attributes: { Token: 'tok', CustomUserData: 'u-1', Enabled: 'true' }
      });
    });

    it('el token ya tenía endpoint de otro usuario: lo reutiliza y lo pasa al usuario actual', async () => {
      const otherArn = 'arn:aws:sns:us-east-1:1:endpoint/GCM/app/abc';
      snsResponds({ Enabled: 'true', Token: 'tok', CustomUserData: 'u-viejo' }, () => {
        throw Object.assign(
          new Error(`Invalid parameter: Token Reason: Endpoint ${otherArn} already exists with the same Token, but different attributes.`),
          { name: 'InvalidParameter', $metadata: { httpStatusCode: 400 } }
        );
      });
      const sender = new SnsPushSender({ client: { send: mockSend } });

      await expect(sender.registerDevice({ deviceToken: 'tok', platform: 'android', userId: 'u-1' })).resolves.toBe(otherArn);

      const set = sentCommands().find(c => c.constructor.name === 'SetEndpointAttributesCommand');
      expect(set!.input).toMatchObject({ EndpointArn: otherArn, Attributes: { CustomUserData: 'u-1' } });
    });

    it('propaga el error del proveedor si no es el del token ya existente', async () => {
      snsResponds({}, () => {
        throw Object.assign(new Error('token inválido'), { name: 'InvalidParameter', $metadata: { httpStatusCode: 400 } });
      });
      const sender = new SnsPushSender({ client: { send: mockSend } });

      await expect(sender.registerDevice({ deviceToken: 'tok', platform: 'android', userId: 'u-1' })).rejects.toThrow('token inválido');
    });

    it('falla si la plataforma no tiene platform application configurada', async () => {
      const sender = new SnsPushSender({ client: { send: mockSend } });

      await expect(sender.registerDevice({ deviceToken: 'tok', platform: 'windows', userId: 'u-1' })).rejects.toThrow(/windows/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    // Regresión: antes se usaba el campo _snsClient (null hasta el primer uso del getter), así que en
    // un proceso recién levantado registrar un dispositivo fallaba siempre con 500.
    it('funciona en frío, sin cliente inyectado ni usado antes', async () => {
      snsResponds({ Enabled: 'true', Token: 'tok', CustomUserData: 'u-1' });
      const sender = new SnsPushSender();

      await expect(sender.registerDevice({ deviceToken: 'tok', platform: 'android', userId: 'u-1' })).resolves.toBe(ENDPOINT_ARN);
    });
  });

  describe('send', () => {
    it('publica el payload por plataforma (APNS y GCM) y pasa el notificationId a la traza', async () => {
      mockSend.mockResolvedValue({ MessageId: 'm-1' });
      const sender = new SnsPushSender({ client: { send: mockSend } });

      const result = await sender.send(ENDPOINT_ARN, { title: 'T', body: 'B', data: { k: 'v' } }, { notificationId: 'notif-1' });

      expect(result).toEqual({ messageId: 'm-1' });
      expect(callProvider).toHaveBeenCalledWith(
        { product: 'sns', endpoint: 'SNS:PublishCommand', notificationId: 'notif-1' },
        expect.any(Function)
      );
      const input = sentCommands()[0]!.input as { TargetArn: string; Message: string; MessageStructure: string };
      expect(input.TargetArn).toBe(ENDPOINT_ARN);
      expect(input.MessageStructure).toBe('json');
      const message = JSON.parse(input.Message) as { default: string; APNS: string; GCM: string };
      expect(message.default).toBe('B');
      expect(JSON.parse(message.APNS)).toEqual({ aps: { alert: { title: 'T', body: 'B' }, sound: 'default', badge: 1 }, data: { k: 'v' } });
      expect(JSON.parse(message.GCM)).toEqual({ notification: { title: 'T', body: 'B', sound: 'default' }, data: { k: 'v' } });
    });

    it('devuelve messageId null si el proveedor no lo informa', async () => {
      mockSend.mockResolvedValue({});
      const sender = new SnsPushSender({ client: { send: mockSend } });

      await expect(sender.send(ENDPOINT_ARN, { title: 'T', body: 'B' })).resolves.toEqual({ messageId: null });
    });
  });

  describe('unregisterDevice', () => {
    it('da de baja el endpoint en el proveedor', async () => {
      mockSend.mockResolvedValue({});
      const sender = new SnsPushSender({ client: { send: mockSend } });

      await sender.unregisterDevice(ENDPOINT_ARN);

      expect(callProvider).toHaveBeenCalledWith({ product: 'sns', endpoint: 'SNS:DeleteEndpoint' }, expect.any(Function));
      expect(sentCommands()[0]!.input).toEqual({ EndpointArn: ENDPOINT_ARN });
    });
  });
});
