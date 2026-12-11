import notificationRepo from '../repositories/notification.repository';
import userPushTokenRepo from '../repositories/user-push-token.repository';
import verificationCodeRepo from '../repositories/verification-code.repository';
import loggerUtilModule from '../../../shared/observability/logger.util';
const { logger } = loggerUtilModule;
import errorMessageModule from '../../../shared/utils/error-message.util';

const { errorMessage } = errorMessageModule;


/** Lo único que se usa de notificationRepo (SOLID: I). */
type NotificationRepoPort = Pick<typeof notificationRepo, 'deleteOldRead'>;
/** Lo único que se usa de userPushTokenRepo (SOLID: I). */
type UserPushTokenRepoPort = Pick<typeof userPushTokenRepo, 'deleteOldInactive'>;
/** Lo único que se usa de verificationCodeRepo (SOLID: I). */
type VerificationCodeRepoPort = Pick<typeof verificationCodeRepo, 'deleteExpired' | 'deleteOldVerified'>;

class NotificationCleanupService {
  notificationRepo: NotificationRepoPort;
  userPushTokenRepo: UserPushTokenRepoPort;
  verificationCodeRepo: VerificationCodeRepoPort;

  /**
   * Dependencias inyectables (SOLID: D). Por defecto se usan las implementaciones
   * reales; en tests u otros contextos se pueden reemplazar:
   *   new NotificationCleanupService({ notificationRepo: fake })
   * @param {object} [deps]
   */
  constructor(deps: NotificationCleanupService.Deps = {}) {
    this.notificationRepo = deps.notificationRepo ?? notificationRepo;
    this.userPushTokenRepo = deps.userPushTokenRepo ?? userPushTokenRepo;
    this.verificationCodeRepo = deps.verificationCodeRepo ?? verificationCodeRepo;
  }

  /**
   * Limpieza de notificaciones antiguas y tokens inactivos
   * @param {number} days - Días de antigüedad (por defecto 90)
   */
  async limpiarNotificacionesAntiguas(days = 90) {
    try {
      const deletedNotifications = await this.notificationRepo.deleteOldRead(days);
      const deletedTokens = await this.userPushTokenRepo.deleteOldInactive(days);

      logger.info('Limpieza completada', {
        notificacionesEliminadas: deletedNotifications,
        tokensEliminados: deletedTokens
      });

      return {
        notificacionesEliminadas: deletedNotifications,
        tokensEliminados: deletedTokens
      };
    } catch (error) {
      logger.warn('Error en limpieza', { error: errorMessage(error) });
      throw error;
    }
  }
  async limpiarCodigosVerificacion(retentionDays = 30) {
    const deletedExpired = await this.verificationCodeRepo.deleteExpired();
    const deletedVerified = await this.verificationCodeRepo.deleteOldVerified(retentionDays);

    logger.info('Limpieza de codigos de verificacion completada', {
      expiradosEliminados: deletedExpired,
      verificadosEliminados: deletedVerified,
      retencionDias: retentionDays
    });

    return { expiradosEliminados: deletedExpired, verificadosEliminados: deletedVerified };
  }
}

// eslint-disable-next-line @typescript-eslint/no-namespace
namespace NotificationCleanupService {
  /** Dependencias inyectables (SOLID: D); sin ellas se usan las instancias reales. */
  export interface Deps {
    notificationRepo?: NotificationRepoPort;
    userPushTokenRepo?: UserPushTokenRepoPort;
    verificationCodeRepo?: VerificationCodeRepoPort;
  }
}

export default Object.assign(new NotificationCleanupService(), { NotificationCleanupService });
