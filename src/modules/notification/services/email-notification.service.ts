import loggerUtilModule from '../../../shared/observability/logger.util';
const { logger } = loggerUtilModule;
import MaskingUtil from '../../../shared/security/masking.util';
import emailSender from '../../../shared/infra/email-sender';
import type { EmailAttachment, EmailSender, EmailSendResult } from '../../../shared/infra/email-sender';
import emailSuppressionService from './email-suppression.service';
import NotificationContentUtil from '../utils/notification-content.util';
import type * as Types from '../notification.types';
import errorMessageModule from '../../../shared/utils/error-message.util';

const { errorMessage } = errorMessageModule;
import auditModule from '../../audit';
const { audit } = auditModule;


// Canal de email. Acá vive solo la lógica de negocio del email: qué se envía (plantillas del tipo,
// layout de la categoría), a quién no se le envía (lista de supresión por rebotes duros) y qué
// queda auditado. El transporte — proveedor, comandos, MIME, límites — está detrás del puerto
// EmailSender (shared/infra/email-sender), así que cambiar de proveedor no toca este archivo.

class EmailNotificationService {
  emailSuppressionService: Pick<typeof emailSuppressionService, 'isSuppressed'>;
  emailSender: EmailSender;

  /**
   * Dependencias inyectables (SOLID: D). Por defecto se usan las implementaciones
   * reales; en tests u otros contextos se pueden reemplazar:
   *   new EmailNotificationService({ emailSender: fake })
   * @param {object} [deps]
   */
  constructor(deps: EmailNotificationService.Deps = {}) {
    this.emailSuppressionService = deps.emailSuppressionService ?? emailSuppressionService;
    this.emailSender = deps.emailSender ?? emailSender;
  }

  /**
   * Envía un email usando los templates de un notification_type
   * @param {string} destinatario       - Email del destinatario
   * @param {Object} notificationType   - Objeto con los templates del notification_type
   * @param {Object} datos              - Datos para reemplazar en los templates
   * @param {string} [notificationId]   - Para correlacionar el log de integración con la notificación
   */
  async enviarNotificacion(destinatario: string, notificationType: EmailNotificationService.TemplateSource, datos: Record<string, unknown>, notificationId: string | null = null) {
    try {
      // El soporte de email lo define la CATEGORÍA del tipo (fuente de verdad).
      const category = notificationType.category || null;
      if (!(category?.supportsEmail ?? true)) {
        logger.warn('La categoría de la notificación no soporta email', {
          notificationType: notificationType.code
        });
        return null;
      }

      if (!notificationType.emailSubjectTemplate || !notificationType.emailBodyTemplate) {
        logger.warn('El tipo de notificación no tiene templates de email configurados', {
          notificationType: notificationType.code
        });
        return null;
      }

      const asunto = this._reemplazarVariables(notificationType.emailSubjectTemplate, datos);
      const contenido = this._reemplazarVariables(notificationType.emailBodyTemplate, datos);
      const cuerpoHtml = this._envolverEnLayout(contenido, category, datos);

      // Los adjuntos (ej: un PDF de comprobante) viajan en metadata.attachments y son específicos
      // del envío, no del tipo: el mismo diseño de email se reutiliza lleve o no adjunto. Si hay
      // adjuntos válidos se usa la ruta con adjuntos; si no, el envío simple de siempre.
      const adjuntos = this._resolverAdjuntos(datos);
      if (adjuntos.length > 0) {
        return await this.enviarEmailConAdjuntos(destinatario, asunto, cuerpoHtml, adjuntos, notificationId);
      }

      return await this.enviarEmail(destinatario, asunto, cuerpoHtml, '', notificationId);
    } catch (error) {
      logger.warn('Error al enviar notificación por email', {
        error: errorMessage(error),
        destinatario,
        notificationType: notificationType.code
      });
      throw error;
    }
  }

  /**
   * Envía un email
   * @param {string} destinatario - Email del destinatario
   * @param {string} asunto       - Asunto del email
   * @param {string} cuerpoHtml   - Cuerpo del email en HTML
   * @param {string} cuerpoTexto  - Cuerpo del email en texto plano (opcional)
   * @param {string} [notificationId] - Para correlacionar el log de integración con la notificación
   */
  async enviarEmail(
    destinatario: string,
    asunto: string,
    cuerpoHtml: string,
    cuerpoTexto = '',
    notificationId: string | null = null
  ): Promise<EmailSendResult | null> {
    if (await this._estaSuprimido(destinatario, notificationId, 'Envío omitido')) {
      return null;
    }

    try {
      const result = await this.emailSender.send(
        { to: destinatario, subject: asunto, html: cuerpoHtml, ...(cuerpoTexto ? { text: cuerpoTexto } : {}) },
        { notificationId }
      );
      logger.info('Email enviado exitosamente', { destinatario, messageId: result.messageId });
      return result;
    } catch (error) {
      logger.warn('Error al enviar email', { error: errorMessage(error), destinatario, asunto });
      throw error;
    }
  }

  /**
   * Envía un email con uno o más archivos adjuntos.
   * Ruta general para adjuntos (PDF, imágenes, etc.). Para emails sin adjunto usar enviarEmail().
   *
   * @param {string} destinatario - Email del destinatario
   * @param {string} asunto       - Asunto del email
   * @param {string} cuerpoHtml   - Cuerpo HTML del email
   * @param {Array<{ filename: string, contentType: string, base64: string }>} adjuntos - ya normalizados
   * @param {string} [notificationId] - Para correlacionar el log de integración con la notificación
   */
  async enviarEmailConAdjuntos(
    destinatario: string,
    asunto: string,
    cuerpoHtml: string,
    adjuntos: EmailNotificationService.Attachment[],
    notificationId: string | null = null
  ): Promise<EmailSendResult | null> {
    if (await this._estaSuprimido(destinatario, notificationId, 'Envío con adjuntos omitido')) {
      return null;
    }

    try {
      const result = await this.emailSender.send(
        { to: destinatario, subject: asunto, html: cuerpoHtml, attachments: adjuntos },
        { notificationId }
      );
      logger.info('Email con adjuntos enviado exitosamente', {
        destinatario,
        adjuntos: adjuntos.length,
        messageId: result.messageId
      });
      return result;
    } catch (error) {
      logger.warn('Error al enviar email con adjuntos', { error: errorMessage(error), destinatario });
      throw error;
    }
  }

  /**
   * Wrapper retrocompatible: envía un email con un único PDF adjunto.
   * @param {string} destinatario
   * @param {string} asunto
   * @param {string} cuerpoHtml
   * @param {Buffer} pdfBuffer
   * @param {string} pdfFilename
   */
  enviarEmailConPdf(destinatario: string, asunto: string, cuerpoHtml: string, pdfBuffer: Buffer, pdfFilename: string) {
    const adjuntos = [
      { filename: pdfFilename, contentType: 'application/pdf', base64: pdfBuffer.toString('base64') }
    ];
    return this.enviarEmailConAdjuntos(destinatario, asunto, cuerpoHtml, adjuntos);
  }

  /**
   * Lista de supresión: si la dirección acumuló rebotes duros no se envía (protege la reputación de
   * envío del dominio). No es un error de envío — se omite y queda auditado.
   * @private
   */
  async _estaSuprimido(destinatario: string, notificationId: string | null, motivo: string) {
    if (!(await this.emailSuppressionService.isSuppressed(destinatario))) {
      return false;
    }

    logger.warn(`[EmailNotification] ${motivo}: dirección suprimida por rebotes duros`, {
      destinatario: MaskingUtil.maskEmail(destinatario)
    });
    await audit.record('EMAIL_SUPPRESSED_SEND_SKIPPED', {
      actorId: 'system',
      details: { maskedEmail: MaskingUtil.maskEmail(destinatario), notificationId },
      entityType: 'EmailBounceSuppression',
      entityTable: 'email_bounce_suppressions'
    });
    return true;
  }

  /**
   * Extrae y normaliza los adjuntos de la metadata de la notificación. Cada adjunto puede venir como
   * { filename, contentType, content }, donde content es un Buffer o un string ya en base64 (lo
   * habitual cuando la metadata llega como JSON). Los inválidos (sin filename o sin contenido) se
   * descartan. Extensión futura: soportar `url` para descargar el binario antes de adjuntar.
   * @private
   */
  _resolverAdjuntos(datos: Record<string, unknown> | null | undefined): EmailNotificationService.Attachment[] {
    const raw = datos?.attachments;
    if (!Array.isArray(raw) || raw.length === 0) {
      return [];
    }
    return raw.map(a => this._normalizarAdjunto(a)).filter((a): a is EmailNotificationService.Attachment => a !== null);
  }

  /** @private */
  _normalizarAdjunto(input: unknown): EmailNotificationService.Attachment | null {
    // Viene de metadata JSON: se valida la forma en runtime
    const adjunto = input as { filename?: unknown; contentType?: unknown; content?: unknown } | null;
    if (!adjunto || typeof adjunto.filename !== 'string' || !adjunto.filename) {
      return null;
    }

    let base64: string | null = null;
    if (Buffer.isBuffer(adjunto.content)) {
      base64 = adjunto.content.toString('base64');
    } else if (typeof adjunto.content === 'string' && adjunto.content.length > 0) {
      // Se asume ya codificado en base64 (una metadata JSON no puede transportar un Buffer).
      base64 = adjunto.content;
    }

    if (!base64) {
      logger.warn('Adjunto de email ignorado: sin contenido válido', { filename: adjunto.filename });
      return null;
    }

    return {
      filename: adjunto.filename,
      contentType: typeof adjunto.contentType === 'string' && adjunto.contentType ? adjunto.contentType : 'application/octet-stream',
      base64
    };
  }

  /**
   * Envuelve el contenido (fragmento) de un tipo dentro del layout base de su categoría.
   * El layout debe contener el placeholder {{content}}. Compatibilidad: si la categoría no tiene
   * layout, o si el contenido ya es un documento HTML completo (los templates heredados lo son),
   * se devuelve el contenido tal cual sin envolver.
   * @private
   */
  _envolverEnLayout(contenido: string, category: { emailLayoutTemplate?: string | null } | null | undefined, datos: Record<string, unknown>) {
    const layout = category?.emailLayoutTemplate;
    const yaEsDocumento = /<!doctype|<html/i.test(contenido);

    if (!layout || yaEsDocumento) {
      return contenido;
    }

    // split/join en vez de replace para evitar la interpretación de $-patterns si el contenido
    // trae '$'. Luego se resuelven las variables restantes del layout (ej: {{logoUrl}}).
    const html = layout.split('{{content}}').join(contenido);
    return this._reemplazarVariables(html, datos);
  }

  /**
   * Reemplaza variables {{variable}} en un template
   * @private
   */
  _reemplazarVariables(template: string | null | undefined, datos: unknown) {
    // Una sola implementación de {{variable}} (antes duplicada aquí)
    return NotificationContentUtil.reemplazarVariables(template, datos);
  }
}

// eslint-disable-next-line @typescript-eslint/no-namespace
namespace EmailNotificationService {
  /** Adjunto ya normalizado (contenido en base64). La forma la define el puerto de envío. */
  export type Attachment = EmailAttachment;

  export type TemplateSource = Types.EmailTemplateSource;

  /** Dependencias inyectables (SOLID: D); sin ellas se usan las instancias reales. */
  export interface Deps {
    emailSuppressionService?: Pick<typeof emailSuppressionService, 'isSuppressed'>;
    emailSender?: EmailSender;
  }
}

export default Object.assign(new EmailNotificationService(), { EmailNotificationService });
