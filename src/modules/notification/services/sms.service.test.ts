// src/modules/notification/services/sms.service.test.ts
//
// SmsService — canal de SMS (OTP/transaccional). Se prueba la lógica de negocio con dobles del
// puerto SmsSender y de los repositorios, inyectados por constructor: (1) modo mock → marca
// enviado y no llama al proveedor; (2) circuito abierto → marca fallido y responde circuitOpen;
// (3) camino feliz → markSent con el messageId del proveedor; (4) fallo → markFailed. Además
// enviarSms delega en enviarSmsOtp y resolveE164 arma el E.164.
// El envío al proveedor se prueba en shared/infra/sms-sender.test.ts.

// Las implementaciones reales solo se importan para el default del constructor: se reemplazan por
// objetos vacíos para no arrastrar Prisma al test. Lo que el service usa va inyectado por deps.
jest.mock('../repositories/sms-delivery-attempt.repository', () => ({}));
jest.mock('../../catalogs', () => ({ phonePrefixRepository: {} }));
jest.mock('../../../shared/infra/sms-sender', () => ({}));

// Solo se usa CircuitOpenError; el envío ya no pasa por acá (lo hace el adaptador).
jest.mock('../../../shared/infra/provider-call.util', () => ({
  CircuitOpenError: class CircuitOpenError extends Error {}
}));

jest.mock('../../../shared/security/encryption.util', () => ({ generateHash: jest.fn().mockReturnValue('phone-hash') }));

jest.mock('../../../shared/observability/logger.util', () => ({
  logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn() }
}));

// MOCKS.EXTERNAL_PROVIDERS es mutable: se alterna por test.
jest.mock('../../../shared/constants', () => ({
  MOCKS: { EXTERNAL_PROVIDERS: false }
}));

import { mocked } from 'tests/helpers/mock';
import * as providerCallModule from '../../../shared/infra/provider-call.util';
const { CircuitOpenError } = providerCallModule;
import constantsModule from '../../../shared/constants';
const constants = mocked(constantsModule);
import smsServiceModule from './sms.service';
const { SmsService } = smsServiceModule;

const ATTEMPT_ID = 'att-1';
const okParams = { phoneNumber: '+56911112222', message: 'Tu código es 123456', userId: 'u-1', purpose: 'mfa_login' };

let attemptRepo: { createAttempt: jest.Mock; markSent: jest.Mock; markFailed: jest.Mock };
let phonePrefixRepo: { findById: jest.Mock };
let smsSender: { name: string; send: jest.Mock };
let sms: InstanceType<typeof SmsService>;

describe('SmsService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    constants.MOCKS.EXTERNAL_PROVIDERS = false;
    attemptRepo = {
      createAttempt: jest.fn().mockResolvedValue({ smsDeliveryAttemptId: ATTEMPT_ID, purpose: 'mfa_login' }),
      markSent: jest.fn().mockResolvedValue(undefined),
      markFailed: jest.fn().mockResolvedValue(undefined)
    };
    phonePrefixRepo = { findById: jest.fn() };
    smsSender = { name: 'aws_sms', send: jest.fn().mockResolvedValue({ messageId: 'msg-99' }) };
    sms = new SmsService({
      smsDeliveryAttemptRepository: attemptRepo,
      phonePrefixRepository: phonePrefixRepo,
      smsSender
    });
  });

  describe('enviarSmsOtp — modo mock', () => {
    it('marca enviado con id MOCK-*, no llama al proveedor y responde mock:true', async () => {
      constants.MOCKS.EXTERNAL_PROVIDERS = true;

      const result = await sms.enviarSmsOtp(okParams);

      expect(smsSender.send).not.toHaveBeenCalled();
      expect(attemptRepo.markSent).toHaveBeenCalledWith(ATTEMPT_ID, { providerMessageId: `MOCK-${ATTEMPT_ID}` });
      expect(result).toEqual({ success: true, attemptId: ATTEMPT_ID, mock: true });
    });
  });

  describe('enviarSmsOtp — circuito abierto', () => {
    it('marca fallido y responde circuitOpen', async () => {
      smsSender.send.mockRejectedValue(new CircuitOpenError('aws_sms', 5000));

      const result = await sms.enviarSmsOtp(okParams);

      expect(attemptRepo.markFailed).toHaveBeenCalledWith(
        ATTEMPT_ID,
        expect.objectContaining({ lastError: expect.stringMatching(/Circuit breaker/i) })
      );
      expect(result).toMatchObject({ success: false, attemptId: ATTEMPT_ID, circuitOpen: true });
    });
  });

  describe('enviarSmsOtp — camino feliz', () => {
    it('entrega el mensaje al puerto y marca enviado con el id del proveedor', async () => {
      const result = await sms.enviarSmsOtp(okParams);

      expect(smsSender.send).toHaveBeenCalledWith({ phoneNumber: okParams.phoneNumber, message: okParams.message });
      // el teléfono va hasheado a la tabla de intentos, nunca al log; el proveedor queda registrado
      expect(attemptRepo.createAttempt).toHaveBeenCalledWith(
        expect.objectContaining({ phoneHash: 'phone-hash', purpose: 'mfa_login', provider: 'aws_sms' })
      );
      expect(attemptRepo.markSent).toHaveBeenCalledWith(ATTEMPT_ID, { providerMessageId: 'msg-99' });
      expect(result).toEqual({ success: true, attemptId: ATTEMPT_ID });
    });
  });

  describe('enviarSmsOtp — fallo del proveedor', () => {
    it('marca fallido y responde serviceUnavailable', async () => {
      smsSender.send.mockRejectedValue(new Error('SNS timeout'));

      const result = await sms.enviarSmsOtp(okParams);

      expect(attemptRepo.markFailed).toHaveBeenCalledWith(ATTEMPT_ID, { lastError: 'SNS timeout' });
      expect(result).toMatchObject({ success: false, attemptId: ATTEMPT_ID, error: 'SNS timeout', serviceUnavailable: true });
    });
  });

  describe('enviarSms', () => {
    it('delega en enviarSmsOtp (misma infraestructura)', async () => {
      constants.MOCKS.EXTERNAL_PROVIDERS = true;
      const spy = jest.spyOn(sms, 'enviarSmsOtp');

      await sms.enviarSms({ phoneNumber: '+56911112222', message: 'hola', userId: 'u-2', purpose: 'alerta' });

      expect(spy).toHaveBeenCalledWith({ phoneNumber: '+56911112222', message: 'hola', userId: 'u-2', purpose: 'alerta' });
      spy.mockRestore();
    });
  });

  describe('resolveE164', () => {
    it('devuelve el número tal cual si ya viene en E.164', async () => {
      await expect(sms.resolveE164('+56911112222', 'pref-1')).resolves.toBe('+56911112222');
      expect(phonePrefixRepo.findById).not.toHaveBeenCalled();
    });

    it('devuelve el número local si no hay prefijo', async () => {
      await expect(sms.resolveE164('911112222', null)).resolves.toBe('911112222');
      expect(phonePrefixRepo.findById).not.toHaveBeenCalled();
    });

    it('antepone el prefijo resuelto', async () => {
      phonePrefixRepo.findById.mockResolvedValue({ prefix: '+56' });
      await expect(sms.resolveE164('911112222', 'pref-1')).resolves.toBe('+56911112222');
    });

    it('devuelve el local si el prefijo no resuelve', async () => {
      phonePrefixRepo.findById.mockResolvedValue(null);
      await expect(sms.resolveE164('911112222', 'pref-x')).resolves.toBe('911112222');
    });
  });
});
