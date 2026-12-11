// src/modules/notification/services/email-notification.service.test.ts
//
// EmailNotificationService — canal de email. Se prueba la lógica de negocio con dobles del puerto
// EmailSender y del servicio de supresión, inyectados por constructor: (1) enviarNotificacion →
// soporte por categoría, templates ausentes, ruta con/sin adjuntos y propagación de errores;
// (2) enviarEmail / enviarEmailConAdjuntos → omisión por rebotes duros (con su auditoría) y el
// mensaje que recibe el puerto; (3) los helpers puros de plantillas y adjuntos.
// El transporte (SES, MIME, límite de tamaño) se prueba en shared/infra/email-sender.test.ts.

jest.mock('../../../shared/security/masking.util', () => ({
  maskEmail: jest.fn().mockReturnValue('m***@test.cl'),
  redactPayload: jest.fn(p => p)
}));

jest.mock('../../../shared/observability/logger.util', () => ({
  logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() },
  logAudit: jest.fn()
}));
jest.mock('../../audit/audit.service', () => ({ record: jest.fn() }));

import { mocked, fixture } from 'tests/helpers/mock';
import auditServiceModule from '../../audit/audit.service';
const logAudit = mocked(auditServiceModule).record;
import emailNotificationServiceModule from './email-notification.service';
const { EmailNotificationService } = emailNotificationServiceModule;

const DEST = 'user@test.cl';

let emailSender: { send: jest.Mock };
let emailSuppressionService: { isSuppressed: jest.Mock };
let service: InstanceType<typeof EmailNotificationService>;

beforeEach(() => {
  jest.clearAllMocks();
  emailSender = { send: jest.fn().mockResolvedValue({ messageId: 'ses-msg-1' }) };
  emailSuppressionService = { isSuppressed: jest.fn().mockResolvedValue(false) };
  service = new EmailNotificationService({ emailSender, emailSuppressionService });
});

describe('EmailNotificationService', () => {
  describe('enviarNotificacion', () => {
    const notificationType = {
      code: 'WELCOME',
      emailSubjectTemplate: 'Hola {{nombre}}',
      emailBodyTemplate: 'Bienvenido {{nombre}}',
      category: { supportsEmail: true }
    };

    it('retorna null si la categoría no soporta email', async () => {
      const nt = { ...notificationType, category: { supportsEmail: false } };

      const result = await service.enviarNotificacion(DEST, fixture(nt), { nombre: 'Ana' });

      expect(result).toBeNull();
      expect(emailSender.send).not.toHaveBeenCalled();
    });

    it('retorna null si faltan los templates de email', async () => {
      const nt = { code: 'X', category: { supportsEmail: true } };

      const result = await service.enviarNotificacion(DEST, fixture(nt), {});

      expect(result).toBeNull();
      expect(emailSender.send).not.toHaveBeenCalled();
    });

    it('delega en enviarEmail cuando no hay adjuntos', async () => {
      const spy = jest.spyOn(service, 'enviarEmail').mockResolvedValue({ messageId: 'x' });

      await service.enviarNotificacion(DEST, fixture(notificationType), { nombre: 'Ana' }, 'notif-1');

      expect(spy).toHaveBeenCalledWith(DEST, 'Hola Ana', 'Bienvenido Ana', '', 'notif-1');
      spy.mockRestore();
    });

    it('delega en enviarEmailConAdjuntos cuando hay adjuntos válidos', async () => {
      const spy = jest.spyOn(service, 'enviarEmailConAdjuntos').mockResolvedValue({ messageId: 'x' });
      const datos = { nombre: 'Ana', attachments: [{ filename: 'c.pdf', content: 'BASE64==' }] };

      await service.enviarNotificacion(DEST, fixture(notificationType), datos, 'notif-2');

      expect(spy).toHaveBeenCalledWith(
        DEST,
        'Hola Ana',
        expect.any(String),
        [expect.objectContaining({ filename: 'c.pdf', base64: 'BASE64==' })],
        'notif-2'
      );
      spy.mockRestore();
    });

    it('propaga el error si el envío falla', async () => {
      emailSender.send.mockRejectedValue(new Error('boom'));

      await expect(service.enviarNotificacion(DEST, fixture(notificationType), { nombre: 'Ana' }))
        .rejects.toThrow('boom');
    });

    it('trata la ausencia de categoría como que sí soporta email (default true)', async () => {
      const nt = { code: 'W', emailSubjectTemplate: 'S', emailBodyTemplate: 'B', category: null };

      await service.enviarNotificacion(DEST, nt, {});

      expect(emailSender.send).toHaveBeenCalled();
    });
  });

  describe('enviarEmail', () => {
    it('omite el envío y audita si la dirección está suprimida', async () => {
      emailSuppressionService.isSuppressed.mockResolvedValue(true);

      const result = await service.enviarEmail(DEST, 'S', '<p>hi</p>', '', 'notif-3');

      expect(result).toBeNull();
      expect(logAudit).toHaveBeenCalledWith(
        'EMAIL_SUPPRESSED_SEND_SKIPPED',
        expect.objectContaining({
          actorId: 'system',
          details: expect.objectContaining({ notificationId: 'notif-3' }),
          entityType: 'EmailBounceSuppression'
        })
      );
      expect(emailSender.send).not.toHaveBeenCalled();
    });

    it('entrega el mensaje al puerto con el contexto de la notificación', async () => {
      emailSender.send.mockResolvedValue({ messageId: 'ses-ok' });

      const result = await service.enviarEmail(DEST, 'S', '<p>hi</p>', 'texto', 'notif-4');

      expect(emailSender.send).toHaveBeenCalledWith(
        { to: DEST, subject: 'S', html: '<p>hi</p>', text: 'texto' },
        { notificationId: 'notif-4' }
      );
      expect(result).toEqual({ messageId: 'ses-ok' });
    });

    it('sin cuerpo en texto plano no manda la alternativa de texto', async () => {
      await service.enviarEmail(DEST, 'S', '<p>hi</p>');

      expect(emailSender.send).toHaveBeenCalledWith(
        { to: DEST, subject: 'S', html: '<p>hi</p>' },
        { notificationId: null }
      );
    });

    it('propaga el error del puerto (fallo del proveedor o circuito abierto)', async () => {
      emailSender.send.mockRejectedValue(new Error('SES down'));

      await expect(service.enviarEmail(DEST, 'S', '<p>hi</p>')).rejects.toThrow('SES down');
    });
  });

  describe('enviarEmailConAdjuntos', () => {
    const adjuntos = [{ filename: 'c.pdf', contentType: 'application/pdf', base64: 'QUJD' }];

    it('omite el envío y audita si la dirección está suprimida', async () => {
      emailSuppressionService.isSuppressed.mockResolvedValue(true);

      const result = await service.enviarEmailConAdjuntos(DEST, 'S', '<p>hi</p>', adjuntos);

      expect(result).toBeNull();
      expect(logAudit).toHaveBeenCalledWith('EMAIL_SUPPRESSED_SEND_SKIPPED', expect.objectContaining({ actorId: 'system' }));
      expect(emailSender.send).not.toHaveBeenCalled();
    });

    it('entrega el mensaje con sus adjuntos al puerto', async () => {
      emailSender.send.mockResolvedValue({ messageId: 'ses-raw-ok' });

      const result = await service.enviarEmailConAdjuntos(DEST, 'S', '<p>hi</p>', adjuntos, 'notif-5');

      expect(emailSender.send).toHaveBeenCalledWith(
        { to: DEST, subject: 'S', html: '<p>hi</p>', attachments: adjuntos },
        { notificationId: 'notif-5' }
      );
      expect(result).toEqual({ messageId: 'ses-raw-ok' });
    });

    it('propaga el error del puerto', async () => {
      emailSender.send.mockRejectedValue(new Error('raw fail'));

      await expect(service.enviarEmailConAdjuntos(DEST, 'S', '<p>hi</p>', adjuntos)).rejects.toThrow('raw fail');
    });
  });

  describe('enviarEmailConPdf', () => {
    it('normaliza el PDF a adjunto base64 y delega en enviarEmailConAdjuntos', () => {
      const spy = jest.spyOn(service, 'enviarEmailConAdjuntos').mockReturnValue(fixture('delegado'));
      const pdf = Buffer.from('contenido-pdf');

      const result = service.enviarEmailConPdf(DEST, 'S', '<p>hi</p>', pdf, 'doc.pdf');

      expect(result).toBe(fixture('delegado'));
      expect(spy).toHaveBeenCalledWith(DEST, 'S', '<p>hi</p>', [
        { filename: 'doc.pdf', contentType: 'application/pdf', base64: pdf.toString('base64') }
      ]);
      spy.mockRestore();
    });
  });

  describe('_reemplazarVariables', () => {
    it('reemplaza las variables presentes en los datos', () => {
      expect(service._reemplazarVariables('Hola {{nombre}}', { nombre: 'Ana' })).toBe('Hola Ana');
    });

    it('mantiene el placeholder si la variable no está en los datos', () => {
      expect(service._reemplazarVariables('Hola {{nombre}}', {})).toBe('Hola {{nombre}}');
    });

    it('retorna string vacío si el template es falsy', () => {
      expect(service._reemplazarVariables('', {})).toBe('');
      expect(service._reemplazarVariables(null, {})).toBe('');
    });
  });

  describe('_envolverEnLayout', () => {
    it('devuelve el contenido tal cual si la categoría no tiene layout', () => {
      expect(service._envolverEnLayout('cuerpo', {}, {})).toBe('cuerpo');
    });

    it('devuelve el contenido tal cual si ya es un documento HTML completo', () => {
      const doc = '<html><body>x</body></html>';
      const category = { emailLayoutTemplate: '<div>{{content}}</div>' };
      expect(service._envolverEnLayout(doc, category, {})).toBe(doc);
    });

    it('envuelve el contenido en el layout y resuelve variables restantes', () => {
      const category = { emailLayoutTemplate: '<div>{{content}} - {{logoUrl}}</div>' };
      const result = service._envolverEnLayout('cuerpo', category, { logoUrl: 'L' });
      expect(result).toBe('<div>cuerpo - L</div>');
    });
  });

  describe('_resolverAdjuntos / _normalizarAdjunto', () => {
    it('retorna [] si no hay attachments', () => {
      expect(service._resolverAdjuntos({})).toEqual([]);
      expect(service._resolverAdjuntos({ attachments: [] })).toEqual([]);
    });

    it('normaliza un Buffer a base64', () => {
      const buf = Buffer.from('abc');
      const result = service._resolverAdjuntos({ attachments: [{ filename: 'a.txt', content: buf }] });
      expect(result).toEqual([{ filename: 'a.txt', contentType: 'application/octet-stream', base64: buf.toString('base64') }]);
    });

    it('acepta content string (base64 ya codificado) y aplica contentType por defecto', () => {
      const result = service._resolverAdjuntos({ attachments: [{ filename: 'a.txt', content: 'QUJD' }] });
      expect(result[0]).toMatchObject({ filename: 'a.txt', base64: 'QUJD', contentType: 'application/octet-stream' });
    });

    it('descarta adjuntos sin filename o sin contenido válido', () => {
      const result = service._resolverAdjuntos({
        attachments: [
          { content: 'QUJD' },        // sin filename
          { filename: 'x.txt' },      // sin content
          { filename: 'y.txt', content: '' } // content vacío
        ]
      });
      expect(result).toEqual([]);
    });
  });
});
