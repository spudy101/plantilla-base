// src/modules/notification/services/push-notification.service.test.ts
//
// PushNotificationService — canal de push. Se prueba la lógica de negocio con un doble del puerto
// PushSender inyectado por constructor: (1) registrarDispositivo → plataforma no soportada (400
// antes de tocar el proveedor), camino feliz y traducción de los fallos del proveedor (500
// permanente, 503 transitorio, 503 del circuito tal cual); (2) eliminarDispositivo → OK y fallo;
// (3) enviarPushIndividual → éxito y propagación del error con su código; (4) enviarPushMasivo →
// agregación de estadísticas y endpoints dados de baja (EndpointDisabled).
// La receta del proveedor (endpoints de SNS, payload APNS/GCM) se prueba en shared/infra/push-sender.test.ts.

jest.mock('../../../shared/observability/logger.util', () => ({
  logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn() }
}));

import { mocked } from 'tests/helpers/mock';
import AppError from '../../../shared/http/app-error.util';
import loggerUtilModule from '../../../shared/observability/logger.util';
const { logger } = mocked(loggerUtilModule);
import pushNotificationServiceModule from './push-notification.service';
const { PushNotificationService } = pushNotificationServiceModule;

const DEVICE_REF = 'arn:aws:sns:endpoint:1';

/** Doble del puerto: solo lo que el service usa. */
type SenderDoubles = { supportsPlatform: jest.Mock; registerDevice: jest.Mock; unregisterDevice: jest.Mock; send: jest.Mock };

function fakeSender(overrides: Partial<SenderDoubles> = {}): SenderDoubles {
  return {
    supportsPlatform: jest.fn((platform: string) => ['ios', 'android'].includes(platform.toLowerCase())),
    registerDevice: jest.fn().mockResolvedValue(DEVICE_REF),
    unregisterDevice: jest.fn().mockResolvedValue(undefined),
    send: jest.fn().mockResolvedValue({ messageId: 'm-1' }),
    ...overrides
  };
}

const serviceWith = (sender: ReturnType<typeof fakeSender>) => new PushNotificationService({ pushSender: sender });

describe('PushNotificationService', () => {
  beforeEach(() => jest.clearAllMocks());

  describe('registrarDispositivo', () => {
    it('lanza badRequest (400) si la plataforma no está soportada, antes de tocar al proveedor', async () => {
      const sender = fakeSender();
      const push = serviceWith(sender);

      await expect(push.registrarDispositivo('tok', 'windows', 'u-1')).rejects.toMatchObject({
        statusCode: 400,
        code: 'BAD_REQUEST'
      });
      expect(sender.registerDevice).not.toHaveBeenCalled();
    });

    it('camino feliz: delega en el puerto y devuelve la referencia del dispositivo', async () => {
      const sender = fakeSender();
      const push = serviceWith(sender);

      const result = await push.registrarDispositivo('tok', 'iOS', 'u-1');

      expect(result).toBe(DEVICE_REF);
      expect(sender.registerDevice).toHaveBeenCalledWith({ deviceToken: 'tok', platform: 'iOS', userId: 'u-1' });
      expect(logger.info).toHaveBeenCalledWith(
        'Dispositivo registrado exitosamente',
        expect.objectContaining({ userId: 'u-1', deviceRef: DEVICE_REF })
      );
    });

    it('error que no viene del proveedor (bug nuestro): 500 permanente y registra warning', async () => {
      const sender = fakeSender({ registerDevice: jest.fn().mockRejectedValue(new Error('SNS down')) });

      await expect(serviceWith(sender).registrarDispositivo('tok', 'android', 'u-1')).rejects.toMatchObject({
        statusCode: 500,
        code: 'INTERNAL_ERROR',
        retryable: false
      });
      expect(logger.warn).toHaveBeenCalled();
    });

    it('el proveedor falló de forma transitoria (5xx tras los reintentos): 503 temporal, no 500', async () => {
      const transitorio = Object.assign(new Error('caído'), { name: 'InternalError', $metadata: { httpStatusCode: 500 } });
      const sender = fakeSender({ registerDevice: jest.fn().mockRejectedValue(transitorio) });

      await expect(serviceWith(sender).registrarDispositivo('tok', 'android', 'u-1')).rejects.toMatchObject({
        statusCode: 503,
        retryable: true
      });
    });

    it('el proveedor rechazó la petición (4xx): 500, reintentar no lo arregla', async () => {
      const rechazo = Object.assign(new Error('token inválido'), { name: 'InvalidParameter', $metadata: { httpStatusCode: 400 } });
      const sender = fakeSender({ registerDevice: jest.fn().mockRejectedValue(rechazo) });

      await expect(serviceWith(sender).registrarDispositivo('tok', 'android', 'u-1')).rejects.toMatchObject({
        statusCode: 500,
        retryable: false
      });
    });

    it('circuito abierto: propaga el 503 del circuito en vez de convertirlo en 500', async () => {
      const circuitOpen = new AppError('Servicio externo no disponible temporalmente (sns)', 503, 'CIRCUIT_OPEN', null, true);
      const sender = fakeSender({ registerDevice: jest.fn().mockRejectedValue(circuitOpen) });

      await expect(serviceWith(sender).registrarDispositivo('tok', 'ios', 'u-1')).rejects.toMatchObject({
        statusCode: 503,
        code: 'CIRCUIT_OPEN'
      });
    });
  });

  describe('eliminarDispositivo', () => {
    it('camino feliz: da de baja el dispositivo y devuelve true', async () => {
      const sender = fakeSender();

      await expect(serviceWith(sender).eliminarDispositivo(DEVICE_REF)).resolves.toBe(true);
      expect(sender.unregisterDevice).toHaveBeenCalledWith(DEVICE_REF);
      expect(logger.info).toHaveBeenCalledWith('Dispositivo eliminado exitosamente', { deviceRef: DEVICE_REF });
    });

    it('fallo del proveedor: lanza internal (500)', async () => {
      const sender = fakeSender({ unregisterDevice: jest.fn().mockRejectedValue(new Error('boom')) });

      await expect(serviceWith(sender).eliminarDispositivo(DEVICE_REF)).rejects.toMatchObject({
        statusCode: 500,
        code: 'INTERNAL_ERROR'
      });
      expect(logger.warn).toHaveBeenCalled();
    });
  });

  describe('enviarPushIndividual', () => {
    it('camino feliz: delega en el puerto con el contexto de la notificación', async () => {
      const sender = fakeSender();

      const result = await serviceWith(sender).enviarPushIndividual(DEVICE_REF, 'Titulo', 'Cuerpo', { k: 'v' }, 'notif-1');

      expect(sender.send).toHaveBeenCalledWith(
        DEVICE_REF,
        { title: 'Titulo', body: 'Cuerpo', data: { k: 'v' } },
        { notificationId: 'notif-1' }
      );
      expect(result).toEqual({ messageId: 'm-1' });
      expect(logger.info).toHaveBeenCalledWith('Push individual enviado exitosamente', expect.any(Object));
    });

    it('fallo: propaga el error del proveedor (su name es el código) y registra warning', async () => {
      const sender = fakeSender({ send: jest.fn().mockRejectedValue(Object.assign(new Error('disabled'), { name: 'EndpointDisabled' })) });

      await expect(serviceWith(sender).enviarPushIndividual(DEVICE_REF, 'T', 'B', {}, 'notif-2')).rejects.toMatchObject({
        name: 'EndpointDisabled'
      });
      expect(logger.warn).toHaveBeenCalled();
    });
  });

  describe('enviarPushMasivo', () => {
    it('camino feliz: agrega estadísticas success=total, failed=0', async () => {
      const stats = await serviceWith(fakeSender()).enviarPushMasivo(['arn-a', 'arn-b', 'arn-c'], 'T', 'B');

      expect(stats).toEqual({ success: 3, failed: 0, disabledEndpoints: [] });
      expect(logger.info).toHaveBeenCalledWith('Push masivo completado', expect.objectContaining({ total: 3 }));
    });

    it('cuando los envíos individuales fallan, cuentan como failed', async () => {
      // Antes enviarPushIndividual devolvía null al fallar y estos fallos contaban como success.
      const sender = fakeSender({ send: jest.fn().mockRejectedValue(new Error('todos fallan')) });

      const stats = await serviceWith(sender).enviarPushMasivo(['arn-a', 'arn-b'], 'T', 'B');

      expect(stats).toEqual({ success: 0, failed: 2, disabledEndpoints: [] });
    });

    it('informa los dispositivos dados de baja (EndpointDisabled), no los que fallaron por otra cosa', async () => {
      const disabled = Object.assign(new Error('Endpoint is disabled'), { name: 'EndpointDisabled', $metadata: {} });
      const throttled = Object.assign(new Error('Rate exceeded'), { name: 'Throttling', $metadata: {} });
      const send = jest
        .fn()
        .mockResolvedValueOnce({ messageId: 'm' })
        .mockRejectedValueOnce(disabled)
        .mockRejectedValueOnce(throttled);

      const stats = await serviceWith(fakeSender({ send })).enviarPushMasivo(['arn-a', 'arn-b', 'arn-c'], 'T', 'B');

      expect(stats).toEqual({ success: 1, failed: 2, disabledEndpoints: ['arn-b'] });
    });
  });
});
