import type { SmsDeliveryAttempt } from '../../../shared/database/generated/prisma/client';
import loggerUtilModule from '../../../shared/observability/logger.util';
const { logger } = loggerUtilModule;
import { CircuitOpenError } from '../../../shared/infra/provider-call.util';
import smsSender from '../../../shared/infra/sms-sender';
import type { SmsSender } from '../../../shared/infra/sms-sender';
import EncryptionUtil from '../../../shared/security/encryption.util';
import constantsModule from '../../../shared/constants';
const { MOCKS } = constantsModule;
import smsDeliveryAttemptRepository from '../repositories/sms-delivery-attempt.repository';
import catalogsModule from '../../catalogs';
const { phonePrefixRepository } = catalogsModule;
import errorMessageModule from '../../../shared/utils/error-message.util';

const { errorMessage } = errorMessageModule;

/** Lo único que se usa del repositorio de intentos (SOLID: I). */
type SmsAttemptStore = Pick<typeof smsDeliveryAttemptRepository, 'createAttempt' | 'markSent' | 'markFailed'>;
/** Lo único que se usa del catálogo de prefijos (SOLID: I). */
type PhonePrefixReader = Pick<typeof phonePrefixRepository, 'findById'>;

// === Canal de SMS ===
// Canal de SMS transaccional / OTP. Acá vive la lógica de negocio: el modo mock de entornos no
// productivos, el registro de cada intento en sms_delivery_attempts, el hash del teléfono y el
// armado del E.164. El transporte está detrás del puerto SmsSender (shared/infra/sms-sender), que
// pone la llamada bajo su circuit breaker; si el circuito está abierto el intento queda marcado
// como fallido y el llamador recibe circuitOpen.

class SmsService {
  smsDeliveryAttemptRepository: SmsAttemptStore;
  phonePrefixRepository: PhonePrefixReader;
  smsSender: SmsSender;

  /**
   * Dependencias inyectables (SOLID: D). Por defecto se usan las implementaciones
   * reales; en tests u otros contextos se pueden reemplazar:
   *   new SmsService({ smsDeliveryAttemptRepository: fake, smsSender: fake })
   * @param {object} [deps]
   */
  constructor(deps: SmsService.Deps = {}) {
    this.smsDeliveryAttemptRepository = deps.smsDeliveryAttemptRepository ?? smsDeliveryAttemptRepository;
    this.phonePrefixRepository = deps.phonePrefixRepository ?? phonePrefixRepository;
    this.smsSender = deps.smsSender ?? smsSender;
  }

  /**
   * Envía un SMS de verificación OTP.
   *
   * @param {Object}  params
   * @param {string}  params.phoneNumber  - Número en formato E.164 (+573001234567)
   * @param {string}  params.message      - Texto del SMS (máx 160 caracteres)
   * @param {string}  [params.userId]     - ID del usuario receptor (para trazabilidad)
   * @param {string}  [params.purpose]    - 'otp_verification' | 'mfa_login'
   * @returns {Promise<{success: boolean, attemptId: string, error?: string}>}
   */
  async enviarSmsOtp({
    phoneNumber,
    message,
    userId = null,
    purpose = 'otp_verification'
  }: {
    phoneNumber: string;
    message: string;
    userId?: string | null;
    purpose?: SmsService.Purpose;
  }): Promise<SmsService.SendResult> {
    const phoneHash = EncryptionUtil.generateHash(phoneNumber);

    const attempt = await this.smsDeliveryAttemptRepository.createAttempt({
      userId,
      phoneHash,
      provider: this.smsSender.name,
      purpose
    });

    // Modo mock (no-producción): no se golpea al proveedor. El OTP ya se generó fijo (123456) en el
    // flujo que llama; aquí marcamos el intento como enviado y registramos el consumo simulado.
    if (MOCKS.EXTERNAL_PROVIDERS) {
      return this._mockEnvio(attempt);
    }

    try {
      // El intento (teléfono hasheado, propósito, messageId) queda en sms_delivery_attempts.
      const result = await this.smsSender.send({ phoneNumber, message });
      await this.smsDeliveryAttemptRepository.markSent(attempt.smsDeliveryAttemptId, {
        providerMessageId: result.messageId
      });
      return { success: true, attemptId: attempt.smsDeliveryAttemptId };
    } catch (error) {
      if (error instanceof CircuitOpenError) {
        await this.smsDeliveryAttemptRepository.markFailed(attempt.smsDeliveryAttemptId, {
          lastError: 'Circuit breaker abierto — SMS no disponible'
        });
        return {
          success: false,
          attemptId: attempt.smsDeliveryAttemptId,
          error: 'Servicio SMS no disponible temporalmente',
          circuitOpen: true
        };
      }
      await this.smsDeliveryAttemptRepository.markFailed(attempt.smsDeliveryAttemptId, { lastError: errorMessage(error) });
      return {
        success: false,
        attemptId: attempt.smsDeliveryAttemptId,
        error: errorMessage(error),
        serviceUnavailable: true
      };
    }
  }

  /**
   * Envía un SMS transaccional genérico (no OTP). Alias semántico de enviarSmsOtp: reutiliza toda
   * la infraestructura (mock, circuit breaker, retry, tabla de intentos y logs).
   *
   * @param {Object} params
   * @param {string} params.phoneNumber  - Teléfono en formato E.164
   * @param {string} params.message      - Texto del SMS (máx 160 caracteres)
   * @param {string|null} [params.userId] - ID del receptor (null si no tiene cuenta)
   * @param {string} params.purpose      - Propósito para trazabilidad
   */
  enviarSms({
    phoneNumber,
    message,
    userId = null,
    purpose
  }: {
    phoneNumber: string;
    message: string;
    userId?: string | null;
    purpose: SmsService.Purpose;
  }) {
    return this.enviarSmsOtp({ phoneNumber, message, userId, purpose });
  }

  /**
   * Envío simulado: marca el intento como enviado y registra el consumo mock. NO llama al proveedor
   * ni al circuit breaker.
   * @private
   */
  async _mockEnvio(attempt: Pick<SmsDeliveryAttempt, 'smsDeliveryAttemptId' | 'purpose'>) {
    logger.warn('[SMS] MODO MOCK ACTIVO — SMS no enviado realmente (OTP fijo en entornos no productivos)', {
      attemptId: attempt.smsDeliveryAttemptId,
      purpose: attempt.purpose
    });

    await this.smsDeliveryAttemptRepository.markSent(attempt.smsDeliveryAttemptId, {
      providerMessageId: `MOCK-${attempt.smsDeliveryAttemptId}`
    });

    return { success: true, attemptId: attempt.smsDeliveryAttemptId, mock: true };
  }

  /**
   * Construye el número en formato E.164 a partir del número local + el id de prefijo del país.
   * Si el número ya viene en E.164 (empieza con +) o no hay prefijo resoluble, se devuelve tal cual.
   *
   * @param {string} localNumber - Número local (o ya E.164)
   * @param {string} [prefixId]  - phone_prefix_id del país (ej: resuelve a '+56')
   * @returns {Promise<string>}
   */
  async resolveE164(localNumber: string, prefixId: string | null = null) {
    if (!localNumber || localNumber.startsWith('+')) {
      return localNumber;
    }
    if (!prefixId) {
      return localNumber;
    }
    const prefix = await this.phonePrefixRepository.findById(prefixId);
    return prefix?.prefix ? `${prefix.prefix}${localNumber}` : localNumber;
  }

}

// eslint-disable-next-line @typescript-eslint/no-namespace
namespace SmsService {
  /** Propósito del SMS, para trazabilidad en sms_delivery_attempts (texto libre en la columna). */
  export type Purpose = string;

  export interface SendResult {
    success: boolean;
    attemptId: string;
    error?: string;
    mock?: boolean;
    circuitOpen?: boolean;
    serviceUnavailable?: boolean;
  }

  /** Dependencias inyectables (SOLID: D); sin ellas se usan las instancias reales. */
  export interface Deps {
    smsDeliveryAttemptRepository?: SmsAttemptStore;
    phonePrefixRepository?: PhonePrefixReader;
    smsSender?: SmsSender;
  }
}

export default Object.assign(new SmsService(), { SmsService });
