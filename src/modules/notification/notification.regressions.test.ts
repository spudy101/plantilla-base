// tests/unit/modules/schemas/notification.regressions.test.ts
//
// Regresiones de bugs que destapó el tipado de modules/schemas/notification (fase 4 de la
// migración a TS). Repositorios y modelos se reemplazan por dobles.

jest.mock('../../shared/observability/logger.util', () => ({
  logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
  logAudit: jest.fn()
}));
jest.mock('../audit/audit.service', () => ({ record: jest.fn() }));
jest.mock('./utils/notification-count.util', () => ({ emitCountUpdate: jest.fn() }));
jest.mock('../../shared/database/unit-of-work', () => ({ run: jest.fn((work: () => unknown) => work()) }));

import { fixture } from 'tests/helpers/mock';
import notificationCreationServiceModule from './services/notification-creation.service';
const { NotificationCreationService } = notificationCreationServiceModule;

beforeEach(() => jest.clearAllMocks());

// La regresión del cliente SNS en frío (registrar un dispositivo fallaba con 500 en un proceso
// recién levantado) se cubre donde vive ahora ese cliente: shared/infra/push-sender.test.ts.

describe('NotificationCreationService: entidad relacionada', () => {
  // Antes se escribía relatedEntity_type / relatedEntity_id: columnas inexistentes que Sequelize
  // descartaba, así que la notificación nunca guardaba a qué entidad apuntaba.
  it('guarda related_entity_type y related_entity_id', async () => {
    const notificationRepo = { create: jest.fn().mockResolvedValue({ notificationId: 'n-1' }) };
    const service = new NotificationCreationService(fixture({
      notificationRepo,
      userNotificationPreferenceRepo: { findByUser: jest.fn().mockResolvedValue(null) },
      notificationDeliveryService: { schedule: jest.fn().mockResolvedValue({ deliveries: [], sendNow: false }), sendInBackground: jest.fn() }
    }));
    const notificationType = { notificationTypeId: 'nt-1', category: null };

    await service._crearNotificacionIndividual('u-1', fixture(notificationType), 'T', 'B', { type: 'ApprovalRequest', id: 'ar-1' }, {});

    expect(notificationRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({ relatedEntityType: 'ApprovalRequest', relatedEntityId: 'ar-1' })
    );
  });
});
