// shared/infra/email-sender.ts
//
// Transporte de email: el puerto (EmailSender) y su adaptador de AWS SES.
//
// Por qué existe: la lógica de negocio del email — plantillas, layout de la categoría, lista de
// supresión por rebotes duros, auditoría — vive en el service del módulo notification. Acá está
// solo el "cómo se pone el mensaje en la red": el cliente del proveedor, sus comandos, el MIME de
// los adjuntos y el límite de tamaño que impone. Cambiar de proveedor (SendGrid, Resend, SMTP) es
// escribir otro adaptador de este puerto; el service no se toca.
//
// Las llamadas pasan por callProvider (circuit breaker, reintentos, timeout y una línea de log),
// igual que el resto de los proveedores.

import { SESClient, SendEmailCommand, SendRawEmailCommand } from '@aws-sdk/client-ses';
import { callProvider, AWS_CLIENT_OPTIONS } from './provider-call.util';
import constantsModule from '../constants';

const { notifications, aws } = constantsModule;

/** Adjunto ya normalizado: el contenido viaja en base64. */
export interface EmailAttachment {
  filename: string;
  contentType: string;
  base64: string;
}

/** Un email, en términos del negocio: a quién, con qué asunto y qué cuerpo. */
export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  /** Alternativa en texto plano (opcional). */
  text?: string;
  attachments?: readonly EmailAttachment[];
}

/** Contexto de la llamada: queda en la traza del proveedor para buscarla por notificación. */
export interface EmailSendContext {
  notificationId?: string | null;
}

/** Resultado del envío, sin forma del proveedor. */
export interface EmailSendResult {
  messageId: string | null;
}

/** Puerto: lo único que el negocio necesita de un proveedor de email. */
export interface EmailSender {
  send(message: EmailMessage, context?: EmailSendContext): Promise<EmailSendResult>;
}

/** Lo único que se usa del cliente de SES (un doble de test solo necesita send). */
type SesClient = Pick<InstanceType<typeof SESClient>, 'send'>;

/** Límite del mensaje raw de SES (SendRawEmail): 10 MB incluyendo los adjuntos en base64. */
const SES_RAW_MAX_BYTES = 10 * 1024 * 1024;

/** Adaptador de AWS SES. */
class SesEmailSender implements EmailSender {
  _client: SesClient | null;

  /**
   * Dependencias inyectables (SOLID: D). Sin client se crea el cliente real al primer envío.
   *   new SesEmailSender({ client: fake })
   */
  constructor(deps: SesEmailSender.Deps = {}) {
    this._client = deps.client ?? null;
  }

  // Lazy: el cliente se crea al primer envío, no al importar el módulo. Así aws.region no queda
  // resuelto antes de que la configuración esté lista.
  get client(): SesClient {
    if (!this._client) {
      this._client = new SESClient({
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

  /** Con adjuntos va por SendRawEmail (MIME armado acá); sin adjuntos, por SendEmail. */
  send(message: EmailMessage, context: EmailSendContext = {}): Promise<EmailSendResult> {
    const notificationId = context.notificationId ?? null;
    return message.attachments && message.attachments.length > 0
      ? this._sendRaw(message, message.attachments, notificationId)
      : this._sendSimple(message, notificationId);
  }

  /** @private */
  async _sendSimple(message: EmailMessage, notificationId: string | null): Promise<EmailSendResult> {
    const command = new SendEmailCommand({
      Source: notifications.ses.fromEmail,
      Destination: { ToAddresses: [message.to] },
      Message: {
        Subject: { Data: message.subject, Charset: 'UTF-8' },
        Body: {
          Html: { Data: message.html, Charset: 'UTF-8' },
          ...(message.text ? { Text: { Data: message.text, Charset: 'UTF-8' } } : {})
        }
      }
    });

    const response = await callProvider(
      { product: 'ses', endpoint: 'SES:SendEmailCommand', notificationId },
      abortSignal => this.client.send(command, { abortSignal })
    );
    return { messageId: response.MessageId ?? null };
  }

  /** @private */
  async _sendRaw(
    message: EmailMessage,
    attachments: readonly EmailAttachment[],
    notificationId: string | null
  ): Promise<EmailSendResult> {
    const rawEmail = this._buildMime(message, attachments);
    if (Buffer.byteLength(rawEmail) > SES_RAW_MAX_BYTES) {
      throw new Error('El email con adjuntos supera el límite de 10 MB de SES');
    }

    const command = new SendRawEmailCommand({ RawMessage: { Data: Buffer.from(rawEmail) } });
    const response = await callProvider(
      { product: 'ses', endpoint: 'SES:SendRawEmailCommand', notificationId },
      abortSignal => this.client.send(command, { abortSignal })
    );
    return { messageId: response.MessageId ?? null };
  }

  /**
   * Arma el mensaje MIME multipart/mixed (cuerpo HTML + N adjuntos), todo en base64 para
   * transportar UTF-8 y binarios sin corromperse.
   * @private
   */
  _buildMime(message: EmailMessage, attachments: readonly EmailAttachment[]) {
    const boundary = `BaseProjectMIME${Date.now()}`;
    const from = notifications.ses.fromEmail;
    const subjectEncoded = `=?UTF-8?B?${Buffer.from(message.subject).toString('base64')}?=`;

    const parts = [
      `From: ${from}`,
      `To: ${message.to}`,
      `Subject: ${subjectEncoded}`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/html; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from(message.html, 'utf-8').toString('base64'),
      ''
    ];

    for (const adj of attachments) {
      parts.push(
        `--${boundary}`,
        `Content-Type: ${adj.contentType}`,
        'Content-Transfer-Encoding: base64',
        `Content-Disposition: attachment; filename="${adj.filename}"`,
        '',
        adj.base64,
        ''
      );
    }

    parts.push(`--${boundary}--`);
    return parts.join('\r\n');
  }
}

// eslint-disable-next-line @typescript-eslint/no-namespace
namespace SesEmailSender {
  /** Dependencias inyectables (SOLID: D); sin ellas se usa el cliente real. */
  export interface Deps {
    client?: SesClient;
  }
}

export { SesEmailSender, SES_RAW_MAX_BYTES };
export default Object.assign(new SesEmailSender(), { SesEmailSender });
