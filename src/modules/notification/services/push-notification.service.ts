import loggerUtilModule from '../../../shared/observability/logger.util';
const { logger } = loggerUtilModule;
import AppError from '../../../shared/http/app-error.util';
import pushSender from '../../../shared/infra/push-sender';
import type { DeviceRef, PushSender } from '../../../shared/infra/push-sender';
import { providerFailure } from '../../../shared/infra/provider-errors';
import awsProviderMetaUtilModule from '../../../shared/infra/aws-provider-meta.util';
const { awsErrorCode } = awsProviderMetaUtilModule;
import awsErrorCodesModule from '../../../shared/constants/aws-error-codes';
const { isEndpointDisabled } = awsErrorCodesModule;
import errorMessageModule from '../../../shared/utils/error-message.util';

const { errorMessage } = errorMessageModule;

// Canal de push. Acá vive la lógica de negocio: qué plataformas se aceptan, el fan-out a los
// dispositivos de un usuario con su conteo de éxitos y fallos, y qué dispositivos quedaron dados de
// baja para desactivar su token. El ciclo de vida del endpoint en el proveedor y el formato del
// payload por plataforma están detrás del puerto PushSender (shared/infra/push-sender).

class PushNotificationService {
  pushSender: PushSender;

  /**
   * Dependencias inyectables (SOLID: D). Por defecto se usa el proveedor real:
   *   new PushNotificationService({ pushSender: fake })
   * @param {object} [deps]
   */
  constructor(deps: PushNotificationService.Deps = {}) {
    this.pushSender = deps.pushSender ?? pushSender;
  }

  /**
   * Registra un dispositivo para recibir push notifications.
   * @param {string} deviceToken - Token del dispositivo
   * @param {string} platform    - 'ios' o 'android'
   * @param {string} userId      - ID del usuario
   * @returns {Promise<string|undefined>} Referencia del dispositivo en el proveedor
   */
  async registrarDispositivo(deviceToken: string, platform: string, userId: string) {
    // La validación de plataforma va ANTES del try/catch: dentro, el catch la reenvolvía como
    // AppError.internal (500) y pisaba el statusCode 400 original.
    if (!this.pushSender.supportsPlatform(platform)) {
      throw AppError.badRequest(`Plataforma no soportada: ${platform}`);
    }

    try {
      const deviceRef = await this.pushSender.registerDevice({ deviceToken, platform, userId });
      logger.info('Dispositivo registrado exitosamente', { userId, platform, deviceRef });
      return deviceRef;
    } catch (error) {
      logger.warn('Error al registrar dispositivo', { error: errorMessage(error), userId, platform });
      throw providerFailure(error, 'Error al registrar dispositivo para notificaciones');
    }
  }

  /**
   * Elimina el registro del dispositivo en el proveedor (desregistrar dispositivo)
   * @param {string} deviceRef - Referencia del dispositivo en el proveedor
   */
  async eliminarDispositivo(deviceRef: DeviceRef) {
    try {
      await this.pushSender.unregisterDevice(deviceRef);
      logger.info('Dispositivo eliminado exitosamente', { deviceRef });
      return true;
    } catch (error) {
      logger.warn('Error al eliminar dispositivo', { error: errorMessage(error), deviceRef });
      throw providerFailure(error, 'Error al eliminar dispositivo');
    }
  }

  /**
   * Envía una notificación push a un dispositivo específico
   * @param {string} deviceRef   - Referencia del dispositivo en el proveedor
   * @param {string} title       - Título de la notificación
   * @param {string} body        - Cuerpo de la notificación
   * @param {Object} data        - Datos adicionales (opcional)
   * @param {string} [notificationId] - Queda en la traza de la llamada, para buscarla por notificación
   * Si falla, lanza el error del proveedor (su `name` es el código: EndpointDisabled, …).
   */
  async enviarPushIndividual(
    deviceRef: DeviceRef,
    title: string,
    body: string,
    data: Record<string, unknown> = {},
    notificationId: string | null = null
  ) {
    try {
      const result = await this.pushSender.send(deviceRef, { title, body, data }, { notificationId });
      logger.info('Push individual enviado exitosamente', { deviceRef, title });
      return result;
    } catch (error) {
      logger.warn('Error al enviar push individual', { error: errorMessage(error), deviceRef });
      throw error;
    }
  }

  /**
   * Envía notificaciones push masivas a múltiples dispositivos
   * @param {Array<string>} deviceRefs - Referencias de los dispositivos
   * @param {string} title             - Título
   * @param {string} body              - Cuerpo
   * @param {Object} data              - Datos adicionales (opcional)
   * @returns {Promise<{ success: number, failed: number, disabledEndpoints: string[] }>} disabledEndpoints: los
   *   que el proveedor reportó dados de baja (EndpointDisabled), para desactivar su token.
   */
  async enviarPushMasivo(deviceRefs: DeviceRef[], title: string, body: string, data: Record<string, unknown> = {}) {
    try {
      const results = await Promise.all(
        deviceRefs.map(ref =>
          this.enviarPushIndividual(ref, title, body, data)
            .then(() => ({ ref, success: true, disabled: false }))
            .catch((error: unknown) => ({ ref, success: false, disabled: isEndpointDisabled(awsErrorCode(error)) }))
        )
      );

      const stats = {
        success: results.filter(r => r.success).length,
        failed: results.filter(r => !r.success).length,
        disabledEndpoints: results.filter(r => r.disabled).map(r => r.ref)
      };

      logger.info('Push masivo completado', {
        success: stats.success,
        failed: stats.failed,
        disabled: stats.disabledEndpoints.length,
        total: deviceRefs.length,
        title
      });
      return stats;
    } catch (error) {
      logger.warn('Error al enviar push masivo', { error: errorMessage(error) });
      return { success: 0, failed: deviceRefs.length, disabledEndpoints: [] as string[] };
    }
  }
}

// eslint-disable-next-line @typescript-eslint/no-namespace
namespace PushNotificationService {
  /** Dependencias inyectables (SOLID: D); sin ellas se usa el proveedor real. */
  export interface Deps {
    pushSender?: PushSender;
  }
}

export default Object.assign(new PushNotificationService(), { PushNotificationService });
