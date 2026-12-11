// src/shared/infra/email-sender.test.ts
//
// SesEmailSender — adaptador de AWS SES del puerto EmailSender. Acá se prueba el transporte, que
// antes estaba mezclado en el test del service: elegir SendEmail o SendRawEmail según haya
// adjuntos, el MIME multipart que arma la ruta con adjuntos, el límite de 10 MB del proveedor y la
// normalización del resultado. callProvider se mockea ejecutando la llamada, así se puede assertar
// el comando que recibe SES.

const mockSend = jest.fn();

jest.mock('@aws-sdk/client-ses', () => ({
  SESClient: jest.fn().mockImplementation(() => ({ send: mockSend })),
  SendEmailCommand: class {
    constructor(readonly input: Record<string, unknown>) {}
  },
  SendRawEmailCommand: class {
    constructor(readonly input: Record<string, unknown>) {}
  }
}));

jest.mock('./provider-call.util', () => ({
  callProvider: jest.fn(),
  AWS_CLIENT_OPTIONS: { maxAttempts: 1 }
}));

jest.mock('../constants', () => ({
  aws: { region: 'us-east-1', accessKeyId: 'ak', secretAccessKey: 'sk' },
  notifications: { ses: { fromEmail: 'no-reply@test.cl' } }
}));

import { mocked } from 'tests/helpers/mock';
import * as providerCallModule from './provider-call.util';
const callProvider = mocked(providerCallModule.callProvider);
import emailSenderModule from './email-sender';
const { SesEmailSender } = emailSenderModule;

const DEST = 'user@test.cl';
const sentCommand = () => mockSend.mock.calls[0]![0] as { constructor: { name: string }; input: Record<string, unknown> };

describe('SesEmailSender', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSend.mockResolvedValue({ MessageId: 'ses-msg-1' });
    // callProvider ejecuta la llamada (su breaker/reintentos se prueban en provider-call.util.test).
    callProvider.mockImplementation((_meta: unknown, fn: (signal: AbortSignal) => unknown) => fn(new AbortController().signal));
  });

  describe('sin adjuntos', () => {
    it('envía con SendEmail, pasa el remitente configurado y normaliza el resultado', async () => {
      const sender = new SesEmailSender({ client: { send: mockSend } });

      const result = await sender.send(
        { to: DEST, subject: 'Asunto', html: '<p>hi</p>', text: 'hi' },
        { notificationId: 'notif-1' }
      );

      expect(result).toEqual({ messageId: 'ses-msg-1' });
      expect(callProvider).toHaveBeenCalledWith(
        { product: 'ses', endpoint: 'SES:SendEmailCommand', notificationId: 'notif-1' },
        expect.any(Function)
      );
      expect(sentCommand().constructor.name).toBe('SendEmailCommand');
      expect(sentCommand().input).toEqual({
        Source: 'no-reply@test.cl',
        Destination: { ToAddresses: [DEST] },
        Message: {
          Subject: { Data: 'Asunto', Charset: 'UTF-8' },
          Body: {
            Html: { Data: '<p>hi</p>', Charset: 'UTF-8' },
            Text: { Data: 'hi', Charset: 'UTF-8' }
          }
        }
      });
    });

    it('omite la parte de texto plano si el mensaje no la trae', async () => {
      const sender = new SesEmailSender({ client: { send: mockSend } });

      await sender.send({ to: DEST, subject: 'A', html: '<p>hi</p>' });

      const body = (sentCommand().input.Message as { Body: Record<string, unknown> }).Body;
      expect(body).not.toHaveProperty('Text');
    });

    it('devuelve messageId null si el proveedor no lo informa', async () => {
      mockSend.mockResolvedValue({});
      const sender = new SesEmailSender({ client: { send: mockSend } });

      await expect(sender.send({ to: DEST, subject: 'A', html: 'x' })).resolves.toEqual({ messageId: null });
    });
  });

  describe('con adjuntos', () => {
    const adjuntos = [{ filename: 'c.pdf', contentType: 'application/pdf', base64: 'QUJD' }];

    it('envía con SendRawEmail y arma el MIME multipart con el cuerpo y cada adjunto', async () => {
      const sender = new SesEmailSender({ client: { send: mockSend } });

      const result = await sender.send(
        { to: DEST, subject: 'Año', html: '<p>hi</p>', attachments: adjuntos },
        { notificationId: 'notif-2' }
      );

      expect(result).toEqual({ messageId: 'ses-msg-1' });
      expect(callProvider).toHaveBeenCalledWith(
        { product: 'ses', endpoint: 'SES:SendRawEmailCommand', notificationId: 'notif-2' },
        expect.any(Function)
      );
      expect(sentCommand().constructor.name).toBe('SendRawEmailCommand');

      const raw = ((sentCommand().input.RawMessage as { Data: Buffer }).Data).toString();
      expect(raw).toContain('From: no-reply@test.cl');
      expect(raw).toContain(`To: ${DEST}`);
      // El asunto viaja codificado en base64 para no romper el UTF-8 en la cabecera.
      expect(raw).toContain(`Subject: =?UTF-8?B?${Buffer.from('Año').toString('base64')}?=`);
      expect(raw).toContain('Content-Type: multipart/mixed; boundary=');
      expect(raw).toContain(Buffer.from('<p>hi</p>', 'utf-8').toString('base64'));
      expect(raw).toContain('Content-Disposition: attachment; filename="c.pdf"');
      expect(raw).toContain('QUJD');
    });

    it('rechaza el envío si el mensaje supera el límite de 10 MB del proveedor', async () => {
      const enorme = [{ filename: 'big.bin', contentType: 'application/octet-stream', base64: 'A'.repeat(11 * 1024 * 1024) }];
      const sender = new SesEmailSender({ client: { send: mockSend } });

      await expect(sender.send({ to: DEST, subject: 'S', html: '<p>hi</p>', attachments: enorme })).rejects.toThrow(/10 MB/);
      expect(callProvider).not.toHaveBeenCalled();
    });
  });

  it('crea el cliente real al primer envío si no se inyectó uno (lazy)', async () => {
    const sender = new SesEmailSender();

    await expect(sender.send({ to: DEST, subject: 'A', html: 'x' })).resolves.toEqual({ messageId: 'ses-msg-1' });
  });
});
