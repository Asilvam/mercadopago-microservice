import { ServiceUnavailableException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { MercadopagoService } from './mercadopago.service';
import { AuditLogService } from '../audit-log/audit-log.service';
import { AUDIT_ACTIONS } from '../audit-log/audit-log.constants';
import { WebhookInboxService } from '../audit-log/webhook-inbox.service';

// Mock del SDK de MercadoPago
jest.mock('mercadopago', () => {
  const mockPreferenceCreate = jest.fn();
  const mockPaymentGet = jest.fn();
  const mockPaymentSearch = jest.fn();
  const mockSignatureValidate = jest.fn();
  class MockInvalidWebhookSignatureError extends Error {
    constructor(public readonly reason: string) {
      super(`Invalid webhook signature: ${reason}`);
    }
  }
  return {
    MercadoPagoConfig: jest.fn().mockImplementation(() => ({})),
    Preference: jest.fn().mockImplementation(() => ({
      create: mockPreferenceCreate,
    })),
    Payment: jest.fn().mockImplementation(() => ({
      get: mockPaymentGet,
      search: mockPaymentSearch,
    })),
    WebhookSignatureValidator: { validate: mockSignatureValidate },
    InvalidWebhookSignatureError: MockInvalidWebhookSignatureError,
    __mockPreferenceCreate: mockPreferenceCreate,
    __mockPaymentGet: mockPaymentGet,
    __mockPaymentSearch: mockPaymentSearch,
    __mockSignatureValidate: mockSignatureValidate,
  };
});

// Mock de fetch global
const mockFetch = jest.fn();
global.fetch = mockFetch as any;

// Mock de uuid
jest.mock('uuid', () => ({
  v4: jest.fn(() => 'aaaabbbb-cccc-dddd-eeee-ffffgggghhhh'),
}));

describe('MercadopagoService', () => {
  let service: MercadopagoService;
  let auditLogService: jest.Mocked<AuditLogService>;
  let mockPreferenceCreate: jest.Mock;
  let mockPaymentGet: jest.Mock;
  let mockSignatureValidate: jest.Mock;

  const envConfig: Record<string, string> = {
    MP_ACCESS_TOKEN: 'TEST-access-token-123',
    BACKEND_URL: 'http://localhost:4000',
    MP_SUCCESS_URL: 'http://localhost/success',
    MP_FAILURE_URL: 'http://localhost/failure',
    MP_PENDING_URL: 'http://localhost/pending',
    NOTIFICATION_URL: 'http://localhost/webhook',
    MP_WEBHOOK_SECRET: 'webhook-secret',
    INTERNAL_API_KEY: 'internal-secret',
  };

  const mockConfigService = {
    get: jest.fn((key: string) => envConfig[key]),
  };

  const mockAuditLogService = {
    createAuditLog: jest.fn().mockResolvedValue(undefined),
    setMongoConnectionStatus: jest.fn(),
  };

  const mockWebhookInboxService = {
    enqueue: jest.fn().mockResolvedValue({ created: true, eventKey: 'event-key' }),
    claimNext: jest.fn().mockResolvedValue(null),
    markProcessed: jest.fn().mockResolvedValue(undefined),
    markFailed: jest.fn().mockResolvedValue(undefined),
    executeEffectOnce: jest.fn().mockImplementation(async (_effectKey: string, _eventKey: string, _effectType: string, handler: () => Promise<void>) => {
      await handler();
      return true;
    }),
  };

  beforeEach(async () => {
    // Obtener referencias a los mocks del SDK
    const mp = jest.requireMock('mercadopago');
    mockPreferenceCreate = mp.__mockPreferenceCreate;
    mockPaymentGet = mp.__mockPaymentGet;
    mockSignatureValidate = mp.__mockSignatureValidate;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MercadopagoService,
        { provide: ConfigService, useValue: mockConfigService },
        { provide: AuditLogService, useValue: mockAuditLogService },
        { provide: WebhookInboxService, useValue: mockWebhookInboxService },
      ],
    }).compile();

    service = module.get<MercadopagoService>(MercadopagoService);
    auditLogService = module.get(AuditLogService);
  });

  afterEach(() => {
    jest.clearAllMocks();
    mockFetch.mockReset();
    envConfig.INTERNAL_API_KEY = 'internal-secret';
  });

  describe('acceptWebhook', () => {
    const webhook = {
      paymentId: 'payment-123',
      eventType: 'payment',
      requestId: 'request-123',
      dataId: 'payment-123',
      xSignature: `ts=${Date.now()},v1=hash`,
      metadata: { source: 'body' },
      payload: { body: { data: { id: 'payment-123' } } },
    };

    it('valida la firma y persiste en el inbox antes de aceptar', async () => {
      const result = await service.acceptWebhook(webhook);

      expect(mockSignatureValidate).toHaveBeenCalledWith(
        expect.objectContaining({
          xSignature: webhook.xSignature,
          xRequestId: webhook.requestId,
          dataId: webhook.dataId,
          secret: 'webhook-secret',
        }),
      );
      expect(mockWebhookInboxService.enqueue).toHaveBeenCalledWith(
        expect.objectContaining({
          paymentId: 'payment-123',
          eventType: 'payment',
          eventKey: expect.any(String),
        }),
      );
      expect(result).toEqual({
        accepted: true,
        duplicate: false,
        eventKey: expect.any(String),
      });
    });

    it('reporta como duplicada una notificación ya persistida', async () => {
      mockWebhookInboxService.enqueue.mockResolvedValueOnce({ created: false, eventKey: 'event-key' });

      await expect(service.acceptWebhook(webhook)).resolves.toEqual(
        expect.objectContaining({
          accepted: true,
          duplicate: true,
        }),
      );
    });

    it('no confirma recepción mientras la persistencia sigue pendiente', async () => {
      let resolvePersistence: (result: { created: boolean; eventKey: string }) => void;
      const pending = new Promise<{ created: boolean; eventKey: string }>((resolve) => {
        resolvePersistence = resolve;
      });
      mockWebhookInboxService.enqueue.mockReturnValueOnce(pending);
      let accepted = false;
      const result = service.acceptWebhook(webhook).then((value) => {
        accepted = true;
        return value;
      });

      await Promise.resolve();
      expect(accepted).toBe(false);
      resolvePersistence({ created: true, eventKey: 'event-key' });
      await expect(result).resolves.toEqual(expect.objectContaining({ accepted: true }));
    });

    it('rechaza una firma inválida sin escribir en el inbox', async () => {
      mockSignatureValidate.mockImplementationOnce(() => {
        throw new Error('SignatureMismatch');
      });

      await expect(service.acceptWebhook(webhook)).rejects.toThrow('Invalid Mercado Pago webhook signature');
      expect(mockWebhookInboxService.enqueue).not.toHaveBeenCalled();
    });

    it('devuelve error temporal cuando el inbox no puede persistir', async () => {
      mockWebhookInboxService.enqueue.mockRejectedValueOnce(new Error('Mongo unavailable'));

      await expect(service.acceptWebhook(webhook)).rejects.toThrow('Webhook persistence unavailable');
    });
  });

  describe('createPaymentPreference', () => {
    const validDto = {
      courtId: 'cancha-1',
      date: '2026-09-01',
      time: '18:00',
      player1: 'Juan Pérez',
      amount: 15000,
      idCourtReserve: 'reserve-001',
    };

    it('debería crear una preferencia y retornar preferenceId e initPoint', async () => {
      mockPreferenceCreate.mockResolvedValue({
        id: 'pref-abc-123',
        init_point: 'https://mercadopago.cl/checkout/pref-abc-123',
      });

      const result = await service.createPaymentPreference(validDto as any);

      expect(result).toEqual({
        preferenceId: 'pref-abc-123',
        initPoint: 'https://mercadopago.cl/checkout/pref-abc-123',
      });
    });

    it('debería enviar los datos correctos al SDK de MercadoPago', async () => {
      mockPreferenceCreate.mockResolvedValue({ id: 'pref-123', init_point: '' });

      await service.createPaymentPreference(validDto as any);

      expect(mockPreferenceCreate).toHaveBeenCalledWith({
        body: expect.objectContaining({
          items: [
            expect.objectContaining({
              title: 'Reserva Jugador: Juan Pérez',
              description: expect.stringContaining('cancha-1'),
              quantity: 1,
              currency_id: 'CLP',
              unit_price: 15000,
              category_id: 'services',
            }),
          ],
          external_reference: 'reserve-001',
          auto_return: 'approved',
          notification_url: 'http://localhost/webhook',
          back_urls: {
            success: 'http://localhost/success?reservation=reserve-001',
            failure: 'http://localhost/failure?reservation=reserve-001',
            pending: 'http://localhost/pending?reservation=reserve-001',
          },
          metadata: {
            courtId: 'cancha-1',
            date: '2026-09-01',
            time: '18:00',
            player1: 'Juan Pérez',
          },
        }),
      });
    });

    it('debería lanzar ServiceUnavailableException si el SDK de MercadoPago falla', async () => {
      mockPreferenceCreate.mockRejectedValue(new Error('Invalid access token'));

      await expect(service.createPaymentPreference(validDto as any)).rejects.toThrow(ServiceUnavailableException);
      await expect(service.createPaymentPreference(validDto as any)).rejects.toThrow(
        'No se pudo crear la preferencia de pago. Intente nuevamente.',
      );
    });

    it('preserves configured return query/hash and replaces only the reservation locator', async () => {
      const previous = envConfig.MP_SUCCESS_URL;
      try {
        envConfig.MP_SUCCESS_URL = 'https://ctq.serviciosasm.cl/payment/success?source=ctq&reservation=old#return';
        mockPreferenceCreate.mockResolvedValue({ id: 'fixture', init_point: 'https://www.mercadopago.cl/checkout/fixture' });
        await service.createPaymentPreference(validDto as any);
        const url = new URL(mockPreferenceCreate.mock.calls[0][0].body.back_urls.success);
        expect(url.searchParams.get('reservation')).toBe(validDto.idCourtReserve);
        expect(url.searchParams.getAll('reservation')).toHaveLength(1);
        expect(url.searchParams.get('source')).toBe('ctq');
        expect(url.hash).toBe('#return');
      } finally {
        envConfig.MP_SUCCESS_URL = previous;
      }
    });

    it('uses the CTQ reservation return URLs without changing amount or notification URL', async () => {
      const snapshot = { ...envConfig };
      try {
        envConfig.MP_SUCCESS_URL = 'https://ctq.serviciosasm.cl/payment/success';
        envConfig.MP_FAILURE_URL = 'https://ctq.serviciosasm.cl/payment/failure';
        envConfig.MP_PENDING_URL = 'https://ctq.serviciosasm.cl/payment/pending';
        mockPreferenceCreate.mockResolvedValue({ id: 'ctq-fixture', init_point: 'https://www.mercadopago.cl/checkout/fixture' });
        await service.createPaymentPreference(validDto as any);
        const body = mockPreferenceCreate.mock.calls[0][0].body;
        expect(body.back_urls).toEqual({
          success: `${envConfig.MP_SUCCESS_URL}?reservation=${validDto.idCourtReserve}`,
          failure: `${envConfig.MP_FAILURE_URL}?reservation=${validDto.idCourtReserve}`,
          pending: `${envConfig.MP_PENDING_URL}?reservation=${validDto.idCourtReserve}`,
        });
        expect(body.items[0].unit_price).toBe(validDto.amount);
        expect(body.external_reference).toBe(validDto.idCourtReserve);
        expect(body.notification_url).toBe(snapshot.NOTIFICATION_URL);
        expect(envConfig.BACKEND_URL).toBe(snapshot.BACKEND_URL);
      } finally {
        Object.assign(envConfig, snapshot);
      }
    });
  });

  describe('hold reconciliation', () => {
    it('reports no payment only after a complete empty search', async () => {
      const search = jest.requireMock('mercadopago').__mockPaymentSearch;
      search.mockResolvedValue({ results: [], paging: { total: 0 } });
      await expect(service.reconcileReservation('reserve-1')).resolves.toEqual({ status: 'unpaid' });
      expect(search).toHaveBeenCalledWith({ options: expect.objectContaining({ external_reference: 'reserve-1' }) });
    });

    it.each(['pending', 'in_process', 'authorized', 'in_mediation'])('keeps the hold for a %s payment', async status => {
      jest.requireMock('mercadopago').__mockPaymentSearch.mockResolvedValue({ results: [{ external_reference: 'reserve-1', status }], paging: { total: 1 } });
      await expect(service.reconcileReservation('reserve-1')).resolves.toEqual({ status: 'processing' });
    });

    it('keeps the hold on incomplete search results', async () => {
      jest.requireMock('mercadopago').__mockPaymentSearch.mockResolvedValue({ results: [], paging: { total: 1 } });
      await expect(service.reconcileReservation('reserve-1')).resolves.toEqual({ status: 'processing' });
    });

    it.each([
      { results: [] },
      { results: [], paging: {} },
      { results: [], paging: { total: -1 } },
      { results: [], paging: { total: '0' } },
      { results: [], paging: { total: 0.5 } },
      { results: [null], paging: { total: 1 } },
      { results: [{ external_reference: 'other', status: 'rejected' }], paging: { total: 1 } },
      { results: [{ external_reference: 'reserve-1' }], paging: { total: 1 } },
    ])('keeps the hold when search metadata or payment data is malformed: %j', async result => {
      jest.requireMock('mercadopago').__mockPaymentSearch.mockResolvedValue(result);
      await expect(service.reconcileReservation('reserve-1')).resolves.toEqual({ status: 'processing' });
      expect(mockWebhookInboxService.enqueue).not.toHaveBeenCalled();
    });

    it('releases only when every returned attempt has finished unsuccessfully', async () => {
      jest.requireMock('mercadopago').__mockPaymentSearch.mockResolvedValue({ results: [
        { external_reference: 'reserve-1', status: 'rejected' }, { external_reference: 'reserve-1', status: 'cancelled' },
      ], paging: { total: 2 } });
      await expect(service.reconcileReservation('reserve-1')).resolves.toEqual({ status: 'rejected' });
    });

    it('persists a verified approval in the inbox before answering', async () => {
      jest.requireMock('mercadopago').__mockPaymentSearch.mockResolvedValue({ results: [{ id: 'pay-1', external_reference: 'reserve-1', status: 'approved' }], paging: { total: 1 } });
      await expect(service.reconcileReservation('reserve-1')).resolves.toEqual({ status: 'approved' });
      expect(mockWebhookInboxService.enqueue).toHaveBeenCalledWith({ eventKey: expect.any(String), paymentId: 'pay-1', eventType: 'payment', payload: { metadata: { source: 'hold-expiration' } } });
    });

    it('propagates a persistence failure so the backend keeps the slot blocked', async () => {
      jest.requireMock('mercadopago').__mockPaymentSearch.mockResolvedValue({ results: [{ id: 'pay-1', external_reference: 'reserve-1', status: 'approved' }], paging: { total: 1 } });
      mockWebhookInboxService.enqueue.mockRejectedValueOnce(new Error('Inbox unavailable'));
      await expect(service.reconcileReservation('reserve-1')).rejects.toThrow('Inbox unavailable');
    });

    it('does not interpret provider failures as an unpaid checkout', async () => {
      jest.requireMock('mercadopago').__mockPaymentSearch.mockRejectedValue(new Error('Provider unavailable'));
      await expect(service.reconcileReservation('reserve-1')).rejects.toThrow('Provider unavailable');
    });

    it('uses the original hold deadline for preference expiration', async () => {
      mockPreferenceCreate.mockResolvedValue({ id: 'pref-1', init_point: 'https://mp.test/pay' });
      await service.createPaymentPreference({ courtId: 'Cancha 1', date: '2030-10-12', time: '20:15-22:00', player1: 'Player', amount: 4000, idCourtReserve: 'r-1', expiresAt: '2030-10-12T23:00:00.000Z' });
      expect(mockPreferenceCreate).toHaveBeenCalledWith({ body: expect.objectContaining({ expires: true, expiration_date_to: '2030-10-12T23:00:00.000Z' }) });
    });
  });

  describe('handleWebhook', () => {
    const paymentId = 'pay-12345';
    const eventType = 'payment';
    const requestMetadata = { source: 'body', ipAddress: '127.0.0.1' };

    const approvedPayment = {
      status: 'approved',
      external_reference: 'reserve-001',
      payer: { email: 'buyer@test.com' },
      transaction_amount: 15000,
      currency_id: 'CLP',
    };

    const rejectedPayment = {
      ...approvedPayment,
      status: 'rejected',
    };

    const pendingPayment = {
      ...approvedPayment,
      status: 'pending',
    };

    beforeEach(() => {
      mockFetch.mockResolvedValue({ ok: true, json: jest.fn().mockResolvedValue({ reservationStatus: 'CONFIRMED' }) });
    });

    it('debería registrar audit log WEBHOOK_RECEIVED al inicio', async () => {
      mockPaymentGet.mockResolvedValue(approvedPayment);

      await service.handleWebhook(paymentId, eventType, requestMetadata);

      expect(auditLogService.createAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          entityType: 'PAYMENT',
          entityId: paymentId,
          action: AUDIT_ACTIONS.WEBHOOK_RECEIVED,
        }),
      );
    });

    it('debería consultar el pago con el SDK de MercadoPago', async () => {
      mockPaymentGet.mockResolvedValue(approvedPayment);

      await service.handleWebhook(paymentId, eventType, requestMetadata);

      expect(mockPaymentGet).toHaveBeenCalledWith({ id: paymentId });
    });

    describe('pago aprobado', () => {
      beforeEach(() => {
        mockPaymentGet.mockResolvedValue(approvedPayment);
      });

      it('debería registrar audit log WEBHOOK_PAYMENT_APPROVED', async () => {
        await service.handleWebhook(paymentId, eventType, requestMetadata);

        expect(auditLogService.createAuditLog).toHaveBeenCalledWith(
          expect.objectContaining({
            action: AUDIT_ACTIONS.WEBHOOK_PAYMENT_APPROVED,
          }),
        );
      });

      it('debería llamar a updateReservationState con la external_reference', async () => {
        await service.handleWebhook(paymentId, eventType, requestMetadata);

        expect(mockFetch).toHaveBeenCalledWith('http://localhost:4000/court-reserve/UpdateStateReserve/reserve-001', expect.objectContaining({ method: 'POST' }));
        expect(mockFetch).toHaveBeenCalledWith(
          'http://localhost:4000/court-reserve/UpdateStateReserve/reserve-001',
          expect.objectContaining({ headers: expect.objectContaining({ 'x-api-key': 'internal-secret' }) }),
        );
      });

      it('debería registrar RESERVATION_UPDATE_OK al actualizar exitosamente', async () => {
        await service.handleWebhook(paymentId, eventType, requestMetadata);

        expect(auditLogService.createAuditLog).toHaveBeenCalledWith(
          expect.objectContaining({
            entityType: 'COURT_RESERVE',
            entityId: 'reserve-001',
            action: AUDIT_ACTIONS.RESERVATION_UPDATE_OK,
          }),
        );
      });

      it('debería enviar correo de confirmación', async () => {
        await service.handleWebhook(paymentId, eventType, requestMetadata);

        expect(mockFetch).toHaveBeenCalledWith(
          'http://localhost:4000/court-reserve/emailconfirmation',
          expect.objectContaining({
            method: 'POST',
            body: expect.stringContaining('reserve-001'),
          }),
        );
      });

      it('does not send a confirmation if the backend flags the payment for review', async () => {
        mockFetch.mockResolvedValue({ ok: true, json: jest.fn().mockResolvedValue({ reservationStatus: 'PAYMENT_REVIEW_REQUIRED' }) });
        await service.handleWebhook(paymentId, eventType, requestMetadata);
        expect(mockFetch.mock.calls.filter(call => call[0].includes('emailconfirmation'))).toHaveLength(0);
      });

      it('debería registrar EMAIL_CONFIRMATION_OK al enviar correo exitosamente', async () => {
        await service.handleWebhook(paymentId, eventType, requestMetadata);

        expect(auditLogService.createAuditLog).toHaveBeenCalledWith(
          expect.objectContaining({
            action: AUDIT_ACTIONS.EMAIL_CONFIRMATION_OK,
          }),
        );
      });
    });

    describe('pago rechazado', () => {
      beforeEach(() => {
        mockPaymentGet.mockResolvedValue(rejectedPayment);
      });

      it('debería registrar audit log WEBHOOK_PAYMENT_REJECTED', async () => {
        await service.handleWebhook(paymentId, eventType, requestMetadata);

        expect(auditLogService.createAuditLog).toHaveBeenCalledWith(
          expect.objectContaining({
            action: AUDIT_ACTIONS.WEBHOOK_PAYMENT_REJECTED,
          }),
        );
      });

      it('debería NO llamar a updateReservationState', async () => {
        await service.handleWebhook(paymentId, eventType, requestMetadata);

        // Solo emailconfirmation debería llamarse, no UpdateStateReserve
        const updateCalls = mockFetch.mock.calls.filter((call) => call[0].includes('UpdateStateReserve'));
        expect(updateCalls).toHaveLength(0);
      });

      it('debería enviar correo de confirmación con status rejected', async () => {
        await service.handleWebhook(paymentId, eventType, requestMetadata);

        expect(mockFetch).toHaveBeenCalledWith(
          'http://localhost:4000/court-reserve/emailconfirmation',
          expect.objectContaining({
            body: JSON.stringify({
              reservationId: 'reserve-001',
              paymentStatus: 'rejected',
            }),
          }),
        );
      });
    });

    describe('pago pendiente', () => {
      beforeEach(() => {
        mockPaymentGet.mockResolvedValue(pendingPayment);
      });

      it('debería registrar audit log WEBHOOK_PAYMENT_PENDING', async () => {
        await service.handleWebhook(paymentId, eventType, requestMetadata);

        expect(auditLogService.createAuditLog).toHaveBeenCalledWith(
          expect.objectContaining({
            action: AUDIT_ACTIONS.WEBHOOK_PAYMENT_PENDING,
          }),
        );
      });

      it('debería NO actualizar reserva', async () => {
        await service.handleWebhook(paymentId, eventType, requestMetadata);

        const updateCalls = mockFetch.mock.calls.filter((call) => call[0].includes('UpdateStateReserve'));
        expect(updateCalls).toHaveLength(0);
      });
    });

    describe('manejo de errores', () => {
      it('debería registrar WEBHOOK_ERROR si el SDK falla al consultar el pago', async () => {
        mockPaymentGet.mockRejectedValue(new Error('Payment not found'));

        await expect(service.handleWebhook(paymentId, eventType, requestMetadata)).rejects.toThrow('Payment not found');

        expect(auditLogService.createAuditLog).toHaveBeenCalledWith(
          expect.objectContaining({
            action: AUDIT_ACTIONS.WEBHOOK_ERROR,
            metadata: expect.objectContaining({
              error: 'Payment not found',
            }),
          }),
        );
      });

      it('debería propagar la excepción para que el inbox reprograme el evento', async () => {
        mockPaymentGet.mockRejectedValue(new Error('Network error'));

        await expect(service.handleWebhook(paymentId, eventType, requestMetadata)).rejects.toThrow('Network error');
      });

      it('debería registrar RESERVATION_UPDATE_ERROR si falla la actualización', async () => {
        mockPaymentGet.mockResolvedValue(approvedPayment);
        mockFetch.mockResolvedValueOnce({ ok: false, status: 500 });

        await expect(service.handleWebhook(paymentId, eventType, requestMetadata)).rejects.toThrow('HTTP 500');

        expect(auditLogService.createAuditLog).toHaveBeenCalledWith(
          expect.objectContaining({
            action: AUDIT_ACTIONS.RESERVATION_UPDATE_ERROR,
          }),
        );
      });
    });

    describe('compatibilidad de callbacks con el backend', () => {
      it.each([
        'approved', 'authorized', 'pending', 'in_process', 'in_mediation',
        'rejected', 'cancelled', 'refunded', 'charged_back',
      ])('autentica y distingue el correo del estado %s', async (status) => {
        mockPaymentGet.mockResolvedValue({ ...approvedPayment, status });

        await service.handleWebhook(paymentId, eventType, requestMetadata);

        expect(mockFetch).toHaveBeenCalledWith(
          'http://localhost:4000/court-reserve/emailconfirmation',
          expect.objectContaining({
            headers: {
              'Content-Type': 'application/json',
              'x-api-key': envConfig.INTERNAL_API_KEY,
              'Idempotency-Key': `mercadopago:${paymentId}:email:${status}`,
            },
            body: JSON.stringify({ reservationId: 'reserve-001', paymentStatus: status }),
          }),
        );
      });

      it('reutiliza las claves de un mismo pago aunque cambie la notificación', async () => {
        mockPaymentGet.mockResolvedValue(approvedPayment);

        await service.handleWebhook(paymentId, eventType, { requestId: 'notification-1' });
        await service.handleWebhook(paymentId, eventType, { requestId: 'notification-2' });

        const updateHeaders = mockFetch.mock.calls
          .filter(([url]) => url.includes('UpdateStateReserve'))
          .map(([, request]) => request.headers);
        const emailHeaders = mockFetch.mock.calls
          .filter(([url]) => url.includes('emailconfirmation'))
          .map(([, request]) => request.headers);

        expect(updateHeaders).toHaveLength(2);
        expect(updateHeaders[0]).toEqual(updateHeaders[1]);
        expect(updateHeaders[0]['Idempotency-Key']).toBe(`mercadopago:${paymentId}:reservation-approved`);
        expect(emailHeaders).toHaveLength(2);
        expect(emailHeaders[0]).toEqual(emailHeaders[1]);
        expect(emailHeaders[0]['Idempotency-Key']).toBe(`mercadopago:${paymentId}:email:approved`);
        expect(updateHeaders[0]['Idempotency-Key']).not.toBe(emailHeaders[0]['Idempotency-Key']);
      });

      it('usa claves de correo distintas cuando el mismo pago cambia de estado', async () => {
        mockPaymentGet.mockResolvedValueOnce(pendingPayment).mockResolvedValueOnce(approvedPayment);

        await service.handleWebhook(paymentId, eventType, requestMetadata);
        await service.handleWebhook(paymentId, eventType, requestMetadata);

        const keys = mockFetch.mock.calls
          .filter(([url]) => url.includes('emailconfirmation'))
          .map(([, request]) => request.headers['Idempotency-Key']);
        expect(keys).toEqual([
          `mercadopago:${paymentId}:email:pending`,
          `mercadopago:${paymentId}:email:approved`,
        ]);
      });

      it('no comparte la clave entre pagos distintos', async () => {
        mockPaymentGet.mockResolvedValue(approvedPayment);

        await service.handleWebhook(paymentId, eventType, requestMetadata);
        await service.handleWebhook('pay-other', eventType, requestMetadata);

        const keys = mockFetch.mock.calls
          .filter(([url]) => url.includes('UpdateStateReserve'))
          .map(([, request]) => request.headers['Idempotency-Key']);
        expect(keys).toEqual([
          `mercadopago:${paymentId}:reservation-approved`,
          'mercadopago:pay-other:reservation-approved',
        ]);
      });

      it.each([
        ['approved', AUDIT_ACTIONS.RESERVATION_UPDATE_ERROR],
        ['pending', AUDIT_ACTIONS.EMAIL_CONFIRMATION_ERROR],
      ])('no envía callbacks sin INTERNAL_API_KEY para estado %s', async (status, action) => {
        delete envConfig.INTERNAL_API_KEY;
        mockPaymentGet.mockResolvedValue({ ...approvedPayment, status });

        await expect(service.handleWebhook(paymentId, eventType, requestMetadata)).rejects.toThrow('INTERNAL_API_KEY is not configured');

        expect(mockFetch).not.toHaveBeenCalled();
        expect(auditLogService.createAuditLog).toHaveBeenCalledWith(
          expect.objectContaining({
            action,
            metadata: expect.objectContaining({
              error: 'INTERNAL_API_KEY is not configured',
            }),
          }),
        );
      });
    });

    describe('external_reference vacío', () => {
      it('debería NO enviar correo si external_reference es vacío', async () => {
        mockPaymentGet.mockResolvedValue({
          ...rejectedPayment,
          external_reference: undefined,
        });

        await service.handleWebhook(paymentId, eventType, requestMetadata);

        const emailCalls = mockFetch.mock.calls.filter((call) => call[0].includes('emailconfirmation'));
        expect(emailCalls).toHaveLength(0);
      });
    });
  });
});
