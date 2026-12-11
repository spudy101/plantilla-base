// src/shared/infra/sms-sender.test.ts
//
// SnsSmsSender — adaptador de AWS SNS del puerto SmsSender. Prueba el envío al proveedor: que pase
// por callProvider con el producto 'aws_sms' (circuito propio del SMS), el comando que recibe SNS
// con el SMSType transaccional, y la normalización del resultado.

const mockSend = jest.fn();

jest.mock('@aws-sdk/client-sns', () => ({
  SNSClient: jest.fn().mockImplementation(() => ({ send: mockSend })),
  PublishCommand: class {
    constructor(readonly input: Record<string, unknown>) {}
  }
}));

jest.mock('./provider-call.util', () => ({
  callProvider: jest.fn(),
  AWS_CLIENT_OPTIONS: { maxAttempts: 1 }
}));

jest.mock('../constants', () => ({
  aws: { region: 'us-east-1', accessKeyId: 'ak', secretAccessKey: 'sk' }
}));

import { mocked } from 'tests/helpers/mock';
import * as providerCallModule from './provider-call.util';
const callProvider = mocked(providerCallModule.callProvider);
import smsSenderModule from './sms-sender';
const { SnsSmsSender } = smsSenderModule;

describe('SnsSmsSender', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSend.mockResolvedValue({ MessageId: 'msg-99' });
    callProvider.mockImplementation((_meta: unknown, fn: (signal: AbortSignal) => unknown) => fn(new AbortController().signal));
  });

  it('se identifica con el nombre del proveedor que queda en el intento', () => {
    expect(new SnsSmsSender().name).toBe('aws_sms');
  });

  it('publica el SMS como transaccional, bajo el circuito de aws_sms', async () => {
    const sender = new SnsSmsSender({ client: { send: mockSend } });

    const result = await sender.send({ phoneNumber: '+56911112222', message: 'Tu código es 123456' });

    expect(result).toEqual({ messageId: 'msg-99' });
    expect(callProvider).toHaveBeenCalledWith(
      { product: 'aws_sms', endpoint: 'SNS:PublishCommand:SMS' },
      expect.any(Function)
    );
    expect((mockSend.mock.calls[0]![0] as { input: Record<string, unknown> }).input).toEqual({
      Message: 'Tu código es 123456',
      PhoneNumber: '+56911112222',
      MessageAttributes: {
        'AWS.SNS.SMS.SMSType': { DataType: 'String', StringValue: 'Transactional' }
      }
    });
  });

  it('devuelve messageId null si el proveedor no lo informa', async () => {
    mockSend.mockResolvedValue({});
    const sender = new SnsSmsSender({ client: { send: mockSend } });

    await expect(sender.send({ phoneNumber: '+5691111', message: 'x' })).resolves.toEqual({ messageId: null });
  });
});
