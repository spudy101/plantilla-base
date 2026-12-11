// shared/infra/sms-sender.ts
//
// Transporte de SMS: el puerto (SmsSender) y su adaptador de AWS SNS.
//
// Por qué existe: la lógica de negocio del SMS — modo mock en entornos no productivos, el registro
// de cada intento en sms_delivery_attempts, el hash del teléfono, qué hacer si el circuito está
// abierto, el armado del E.164 — vive en el service del módulo notification. Acá está solo el envío
// al proveedor. Cambiar a Twilio o a un gateway local es escribir otro adaptador de este puerto.
//
// La llamada pasa por callProvider con el producto 'aws_sms', que tiene su propio circuit breaker:
// el SMS cae sin arrastrar al resto de los envíos por SNS.

import { SNSClient, PublishCommand } from '@aws-sdk/client-sns';
import { callProvider, AWS_CLIENT_OPTIONS } from './provider-call.util';
import constantsModule from '../constants';

const { aws } = constantsModule;

/** Un SMS, en términos del negocio. */
export interface SmsMessage {
  /** Número en formato E.164 (+56912345678). */
  phoneNumber: string;
  message: string;
}

/** Resultado del envío, sin forma del proveedor. */
export interface SmsSendResult {
  messageId: string | null;
}

/** Puerto: lo único que el negocio necesita de un proveedor de SMS. */
export interface SmsSender {
  /** Nombre del proveedor; queda en la fila de sms_delivery_attempts (trazabilidad). */
  readonly name: string;
  send(message: SmsMessage): Promise<SmsSendResult>;
}

/** Lo único que se usa del cliente SNS (un doble de test solo necesita send). */
type SnsClient = Pick<InstanceType<typeof SNSClient>, 'send'>;

const PRODUCT = 'aws_sms' as const;
const ENDPOINT = 'SNS:PublishCommand:SMS';

/** Adaptador de AWS SNS (SMS transaccional). */
class SnsSmsSender implements SmsSender {
  readonly name = PRODUCT;
  _client: SnsClient | null;

  /**
   * Dependencias inyectables (SOLID: D). Sin client se crea el cliente real al primer envío.
   *   new SnsSmsSender({ client: fake })
   */
  constructor(deps: SnsSmsSender.Deps = {}) {
    this._client = deps.client ?? null;
  }

  // Lazy: el cliente se crea al primer envío, no al importar el módulo.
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

  /** SMSType 'Transactional': SNS prioriza la entrega sobre el costo (OTP y avisos de seguridad). */
  async send({ phoneNumber, message }: SmsMessage): Promise<SmsSendResult> {
    const response = await callProvider({ product: PRODUCT, endpoint: ENDPOINT }, abortSignal =>
      this.client.send(
        new PublishCommand({
          Message: message,
          PhoneNumber: phoneNumber,
          MessageAttributes: {
            'AWS.SNS.SMS.SMSType': { DataType: 'String', StringValue: 'Transactional' }
          }
        }),
        { abortSignal }
      )
    );
    return { messageId: response.MessageId ?? null };
  }
}

// eslint-disable-next-line @typescript-eslint/no-namespace
namespace SnsSmsSender {
  /** Dependencias inyectables (SOLID: D); sin ellas se usa el cliente real. */
  export interface Deps {
    client?: SnsClient;
  }
}

export { SnsSmsSender, PRODUCT as SMS_PRODUCT, ENDPOINT as SMS_ENDPOINT };
export default Object.assign(new SnsSmsSender(), { SnsSmsSender });
