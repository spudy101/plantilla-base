// shared/infra/push-sender.ts
//
// Transporte de push: el puerto (PushSender) y su adaptador de AWS SNS.
//
// Por qué existe: la lógica de negocio del push — validar la plataforma pedida, el fan-out a los
// dispositivos de un usuario con su conteo de éxitos/fallos, y dar de baja los tokens que el
// proveedor reporta deshabilitados — vive en el service del módulo notification. Acá está la receta
// del proveedor: el ciclo de vida del endpoint y el formato del payload por plataforma.
//
// Sobre `DeviceRef`: es la referencia opaca del dispositivo en el proveedor. En SNS es el
// EndpointArn; en FCM sería el registration token. El negocio la guarda y la devuelve sin
// interpretarla, así que cambiar de proveedor no cambia el modelo de datos.

import {
  SNSClient,
  CreatePlatformEndpointCommand,
  DeleteEndpointCommand,
  GetEndpointAttributesCommand,
  PublishCommand,
  SetEndpointAttributesCommand
} from '@aws-sdk/client-sns';
import { callProvider, AWS_CLIENT_OPTIONS } from './provider-call.util';
import awsProviderMetaUtilModule from './aws-provider-meta.util';
import loggerUtilModule from '../observability/logger.util';
import constantsModule from '../constants';
import errorMessageModule from '../utils/error-message.util';

const { awsErrorCode } = awsProviderMetaUtilModule;
const { logger } = loggerUtilModule;
const { notifications, aws } = constantsModule;
const { errorMessage } = errorMessageModule;

/** Referencia opaca del dispositivo en el proveedor (en SNS, el EndpointArn). */
export type DeviceRef = string;

/** Una notificación push, en términos del negocio. */
export interface PushMessage {
  title: string;
  body: string;
  data?: Record<string, unknown>;
}

/** Contexto de la llamada: queda en la traza del proveedor para buscarla por notificación. */
export interface PushSendContext {
  notificationId?: string | null;
}

/** Resultado del envío, sin forma del proveedor. */
export interface PushSendResult {
  messageId: string | null;
}

/** Datos del dispositivo a registrar. */
export interface DeviceRegistration {
  deviceToken: string;
  platform: string;
  userId: string;
}

/** Puerto: lo único que el negocio necesita de un proveedor de push. */
export interface PushSender {
  /** Si el proveedor tiene registro configurado para esa plataforma ('ios' | 'android'). */
  supportsPlatform(platform: string): boolean;
  /** Registra el dispositivo (idempotente) y devuelve su referencia en el proveedor. */
  registerDevice(registration: DeviceRegistration): Promise<DeviceRef | undefined>;
  unregisterDevice(deviceRef: DeviceRef): Promise<void>;
  send(deviceRef: DeviceRef, message: PushMessage, context?: PushSendContext): Promise<PushSendResult>;
}

/** Lo único que se usa del cliente SNS (un doble de test solo necesita send). */
type SnsClient = Pick<InstanceType<typeof SNSClient>, 'send'>;

// SNS rechaza CreatePlatformEndpoint si el token ya tiene endpoint con otros atributos (otro usuario
// en el mismo dispositivo) y nombra ese endpoint en el mensaje: lo reutilizamos.
const EXISTING_ENDPOINT_RE = /Endpoint (arn:aws:sns:\S+) already exists with the same [Tt]oken/;

/** Adaptador de AWS SNS (mobile push por platform application). */
class SnsPushSender implements PushSender {
  _client: SnsClient | null;
  declare _platformArns?: Record<string, string | undefined>;

  /**
   * Dependencias inyectables (SOLID: D). Sin client se crea el cliente real al primer uso.
   *   new SnsPushSender({ client: fake })
   */
  constructor(deps: SnsPushSender.Deps = {}) {
    this._client = deps.client ?? null;
  }

  // Lazy: el cliente se crea al primer uso, no al importar el módulo.
  get client(): SnsClient {
    if (!this._client) {
      this._client = new SNSClient({
        ...AWS_CLIENT_OPTIONS,
        region: aws.region,
        credentials: {
          accessKeyId: aws.accessKeyId,
          secretAccessKey: aws.secretAccessKey
        }
      });
    }
    return this._client;
  }

  /** ARNs de las platform applications, por plataforma. Lazy por el mismo motivo que el cliente. */
  get platformArns(): Record<string, string | undefined> {
    if (!this._platformArns) {
      this._platformArns = {
        ios: notifications.sns.platformArnIos,
        android: notifications.sns.platformArnAndroid
      };
    }
    return this._platformArns;
  }

  supportsPlatform(platform: string): boolean {
    return Boolean(this.platformArns[platform.toLowerCase()]);
  }

  /**
   * Sigue la receta de AWS: crear el endpoint (o reutilizar el que ya tiene ese token) y, si SNS lo
   * dejó deshabilitado (EndpointDisabled) o con otro token/usuario, actualizarlo y habilitarlo.
   * CreatePlatformEndpoint solo no lo rehabilita.
   */
  async registerDevice({ deviceToken, platform, userId }: DeviceRegistration): Promise<DeviceRef | undefined> {
    const platformArn = this.platformArns[platform.toLowerCase()];
    if (!platformArn) {
      throw new Error(`Plataforma sin platform application configurada: ${platform}`);
    }

    const endpointArn = await this._createEndpoint(platformArn, deviceToken, userId);
    if (endpointArn) {
      await this._enableEndpoint(endpointArn, deviceToken, userId);
    }
    return endpointArn;
  }

  async unregisterDevice(deviceRef: DeviceRef): Promise<void> {
    await callProvider({ product: 'sns', endpoint: 'SNS:DeleteEndpoint' }, abortSignal =>
      this.client.send(new DeleteEndpointCommand({ EndpointArn: deviceRef }), { abortSignal })
    );
  }

  async send(deviceRef: DeviceRef, message: PushMessage, context: PushSendContext = {}): Promise<PushSendResult> {
    const command = new PublishCommand({
      TargetArn: deviceRef,
      Message: JSON.stringify(this._payload(message)),
      MessageStructure: 'json'
    });
    const response = await callProvider(
      { product: 'sns', endpoint: 'SNS:PublishCommand', notificationId: context.notificationId ?? null },
      abortSignal => this.client.send(command, { abortSignal })
    );
    return { messageId: response.MessageId ?? null };
  }

  /** Crea el endpoint del token, o devuelve el que ya existe para ese token con otros atributos.
   * @private */
  async _createEndpoint(platformArn: string, deviceToken: string, userId: string): Promise<DeviceRef | undefined> {
    const command = new CreatePlatformEndpointCommand({
      PlatformApplicationArn: platformArn,
      Token: deviceToken,
      CustomUserData: userId
    });
    try {
      // getter (no el campo): el campo es null hasta el primer uso y registrar fallaba siempre en frío
      const response = await callProvider({ product: 'sns', endpoint: 'SNS:CreatePlatformEndpoint' }, abortSignal =>
        this.client.send(command, { abortSignal })
      );
      return response.EndpointArn;
    } catch (error) {
      const existing = awsErrorCode(error) === 'InvalidParameter' ? EXISTING_ENDPOINT_RE.exec(errorMessage(error)) : null;
      if (!existing) throw error;
      return existing[1];
    }
  }

  /** Deja el endpoint habilitado, con el token y el usuario actuales (solo escribe si algo difiere).
   * @private */
  async _enableEndpoint(endpointArn: DeviceRef, deviceToken: string, userId: string): Promise<void> {
    const current = await callProvider({ product: 'sns', endpoint: 'SNS:GetEndpointAttributes' }, abortSignal =>
      this.client.send(new GetEndpointAttributesCommand({ EndpointArn: endpointArn }), { abortSignal })
    );
    const attrs = current.Attributes ?? {};
    if (attrs.Enabled === 'true' && attrs.Token === deviceToken && attrs.CustomUserData === userId) return;

    await callProvider({ product: 'sns', endpoint: 'SNS:SetEndpointAttributes' }, abortSignal =>
      this.client.send(
        new SetEndpointAttributesCommand({
          EndpointArn: endpointArn,
          Attributes: { Token: deviceToken, CustomUserData: userId, Enabled: 'true' }
        }),
        { abortSignal }
      )
    );
    logger.info('Endpoint SNS rehabilitado', { endpointArn, wasEnabled: attrs.Enabled === 'true', userId });
  }

  /** El payload por plataforma es formato del proveedor: SNS enruta por clave (APNS / GCM).
   * @private */
  _payload({ title, body, data = {} }: PushMessage) {
    return {
      default: body,
      APNS: JSON.stringify({
        aps: {
          alert: { title, body },
          sound: 'default',
          badge: 1
        },
        data
      }),
      GCM: JSON.stringify({
        notification: { title, body, sound: 'default' },
        data
      })
    };
  }
}

// eslint-disable-next-line @typescript-eslint/no-namespace
namespace SnsPushSender {
  /** Dependencias inyectables (SOLID: D); sin ellas se usa el cliente real. */
  export interface Deps {
    client?: SnsClient;
  }
}

export { SnsPushSender };
export default Object.assign(new SnsPushSender(), { SnsPushSender });
