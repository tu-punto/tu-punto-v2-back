# Completar la API de entregas para sistemas externos

Fecha: 2026-12-29
Estado: propuesta para revisión del usuario; implementación pendiente.

## Objetivo y alcance

Completar la tarea original documentada en `interno/docs/superpowers/specs/2026-11-09-external-delivery-api-design.md`: un vendedor conecta su sistema y registra entregas con productos de stock o paquetes simples. Incluir configuración desde el panel, documentación en español y pruebas funcionales y de seguridad.

Proyectos: `tu-punto-v2-back` y `tu-punto-v2-front`. Revisar compatibilidad con `tp-catalog`, sin cambiar su contrato ni utilizar su token interno para clientes externos. `tp-saas` queda fuera de esta entrega; es otra aplicación aunque contiene una copia del conector.

## Hallazgos confirmados en el código

- `src/routes/externalIntegration.routes.ts` contiene el conector parcial, montado desde `src/routes.ts`.
- Hay creación, listado y activación de claves, pero faltan regeneración, mapeos de SKU y actividad en el panel.
- La creación `simple` falla explícitamente. La creación `stock` no procesa artículos ni vincula ventas del vendedor.
- La comprobación de duplicados sucede antes de crear el pedido y no protege dos peticiones simultáneas.
- La respuesta de actualización devuelve el documento de integración, incluido su hash; debe reemplazarse por una proyección explícita.
- El servicio de paquetes simples valida servicio contratado, sucursales y tarifas. Su conversión operativa exige etiqueta impresa. La API necesita un adaptador explícito y no debe fingir impresión ni escalar el rol del vendedor a superadmin.
- Los servicios existentes producen efectos secundarios y no todos aceptan sesiones. Envolver únicamente el router en una transacción no garantiza atomicidad.

## Alternativas

1. **Recomendada: API propia de Tu Punto con claves por integración**, adaptadores a las reglas actuales, panel y documentación. Completa el alcance original y mantiene control de permisos, stock y duplicados.
2. Conectores específicos para cada plataforma: útiles después, pero requieren mantener varios contratos y no resuelven por sí solos una API general.
3. Abrir el conector interno del catálogo: reutiliza parte del trabajo, pero mezcla credenciales, confianza y reglas de dos sistemas. Se descarta para esta entrega.

## Contrato externo

- Mantener `POST /integration/deliveries` y `Authorization: Bearer <api-key>`.
- Exigir `externalOrderId`, `type`, cliente y ruta. Tipos permitidos: `stock` y `simple`.
- Stock: artículos con `sku` y cantidad entera positiva. El vendedor configura por integración el SKU, producto, variante y sucursal de origen. Resolver precios y reglas comerciales desde Tu Punto.
- Simple: descripción, tamaño/espacios conforme a las reglas vigentes, sucursales autorizadas y monto de mercancía a cobrar, si corresponde. Ese monto no equivale a un pago recibido ni permite alterar la tarifa del servicio.
- El vendedor y remitente se obtienen de la integración y su cuenta. No se aceptan identificadores para actuar como otro vendedor.
- Validar estructura completa y campos desconocidos antes de ejecutar cambios. Rechazar valores de estado, guía, QR, saldo, comisión, precios internos o confirmaciones de pago controlados por el servidor.
- Respuesta con referencia externa, identificadores de la operación, estado inicial y datos de seguimiento permitidos para esa misma integración. No devolver documentos MongoDB completos.
- Documentar códigos estables de error y estados HTTP, incluidos validación, autenticación, permisos, conflicto, stock insuficiente, límites y fallos internos.
- Añadir consulta por referencia externa limitada a la integración autenticada, para recuperar el resultado después de perder una respuesta.
- Proporcionar consulta mínima de sucursales/rutas y SKU habilitados para esa integración, sin publicar inventarios ni cuentas de terceros.

## Creación y consistencia

Separar rutas, validación, autenticación, administración, orquestación y adaptadores. Reutilizar reglas de negocio existentes mediante funciones compartidas donde sea necesario; evitar copiar una segunda fórmula de tarifas o comisión.

### Stock

Validar todas las líneas y agrupar repeticiones del mismo SKU antes de comprobar cantidades. Comprobar propiedad de producto, variante, disponibilidad y sucursal. Crear pedido y ventas, asociar vendedor, descontar existencias con condición atómica y registrar auditoría. El ciclo posterior de edición, cancelación y eliminación debe mantener la restauración de stock y contabilidad existente.

### Simple

Validar servicio habilitado y ruta del vendedor, calcular tarifa vigente y crear paquete y entrega relacionados en estado inicial pendiente. La recepción física, impresión de etiquetas y movimientos posteriores siguen siendo operativos; la API no confirma que esos hechos hayan sucedido. Implementar esta entrada mediante un adaptador explícito a las reglas compartidas, sin usar privilegios de superadmin, marcar `qr_impreso` artificialmente ni registrar cobros recibidos.

### Idempotencia y fallos

- Índice único por integración y referencia externa, con toma atómica de la operación antes de crear entidades.
- Huella de la representación normalizada: cambiar el orden de propiedades JSON no cambia el pedido.
- Reintento idéntico finalizado devuelve el resultado original; contenido diferente devuelve conflicto; solicitud concurrente en curso no crea otro pedido.
- Guardar referencias suficientes para recuperar operaciones tras una interrupción. No liberar ni reejecutar a ciegas una operación de resultado incierto.
- Preferir transacción MongoDB para pedido, ventas/paquete, stock y registro de éxito. Propagar la sesión a todas las escrituras participantes. Si el entorno no soporta transacciones, fallar de forma explícita antes de modificar datos en vez de degradar silenciosamente la garantía.
- Ejecutar notificaciones y otros efectos externos después de confirmar los datos; un fallo de notificación no convierte un pedido creado en un error que invite a duplicarlo.
- Registrar fallos con códigos y diagnóstico acotado; no guardar claves ni cuerpos completos con datos personales.
- Mantener compatibilidad con registros y claves ya existentes. Preparar los nuevos índices y comprobar duplicados antes de habilitar tráfico.

## Autenticación, autorización y protección de datos

- Claves aleatorias por integración, hash persistido, visualización del secreto solo al crear o regenerar. Nunca devolver el hash ni almacenarlo en el frontend.
- Exigir formato Bearer y tipo de clave correctos. Revocación y regeneración invalidan nuevas solicitudes con la clave anterior.
- Comprobar estado y acceso del vendedor también en el ingreso externo; no basta con que la clave siga activa.
- Administración con sesión de vendedor y comprobación exacta de propiedad en cada consulta y modificación, incluidos mapeos y actividad. No admitir sellerId del cliente como autoridad.
- Proteger mutaciones del panel autenticadas por cookie frente a solicitudes de otros orígenes, respetando clientes legítimos y configuración existente.
- DTOs con lista de campos permitidos, límites de longitudes, artículos y cantidades, números finitos y documentos identificados por valores escalares. Rechazar objetos en campos destinados a identificadores y no interpolar filtros MongoDB enviados por clientes.
- Límites de cuerpo, paginación, integraciones y mapeos; límites de solicitudes antes y después de autenticar. No confiar en `x-forwarded-for` arbitrario como forma de eludirlos. Documentar el comportamiento con múltiples instancias y el límite del perímetro requerido para exposición pública.
- Errores internos genéricos con referencia de diagnóstico; no exponer trazas, consultas, credenciales ni información de otros vendedores.
- No descargar URLs suministradas ni ejecutar código recibido. Claves exclusivamente en el servidor del cliente y transporte HTTPS en producción. CORS no sustituye autenticación ni hace segura una clave incrustada en una web pública.
- Pruebas de aislamiento y revisión de dependencias pertinentes. No prometer ausencia absoluta de vulnerabilidades; registrar qué se verificó y las limitaciones reales.

## Panel del vendedor

Agregar “Integraciones” en la navegación y control de acceso existente. Mantener Ant Design y la estructura visual del panel: lista principal con nombre, prefijo, estado y último uso; acciones de crear, pausar y regenerar; confirmación para invalidar una clave; secreto visible en un diálogo de una sola vez.

Detalle con mapeos de SKU, selector de producto/variante/sucursal propios, actividad paginada y acceso a instrucciones. Los registros de actividad muestran referencia externa, tipo, fecha, estado y error seguro. Incluir carga, vacío, error, móvil y controles accesibles. No persistir claves en localStorage, URLs o logs.

## Documentación para usuarios e integradores

Entregar documentación Markdown en el repositorio, accesible desde el panel, y contrato OpenAPI descargable coherente con los DTOs implementados. Mantener estos documentos junto al código, sin depender de una Page o servicio externo.

La guía en español debe incluir:

1. Qué permite la API, diferencias stock/simple y requisitos del vendedor.
2. Crear integración, copiar secreto, configurar sucursales y mapear SKU.
3. URL base configurable y cómo obtenerla; no inventar una URL de producción.
4. Autenticación, rotación, revocación y almacenamiento del secreto en el servidor del integrador.
5. Campos, tipos, obligatoriedad, límites, ejemplos completos y respuestas de ambos flujos.
6. Ejemplos ejecutables con cURL y JavaScript de servidor usando variables de entorno.
7. Idempotencia, concurrencia, recuperación del resultado y política de reintentos con espera.
8. Errores y resolución: SKU desconocido, stock, ruta, vendedor sin servicio, clave inválida y límites.
9. Cobros y tarifas: distinguir valor de mercancía, tarifa y dinero recibido; explicar qué decide Tu Punto.
10. Estados operativos, recepción física, impresión y seguimiento.
11. Puesta en marcha en pruebas antes de producción; ejemplo de extremo a extremo sin utilizar datos reales.
12. Requisitos de despliegue: transacciones, índices, HTTPS, límites distribuidos/perimetrales, registros y recuperación.

## Validación y criterios de cierre

- Compilación backend y build frontend; controles específicos de TypeScript/lint según configuración disponible. Informar fallos previos independientes.
- Pruebas unitarias del contrato, normalización y respuestas seguras.
- Pruebas HTTP de claves inválidas, desactivadas y regeneradas; administración sin sesión o desde otra cuenta; acceso a mapeos, estado y actividad ajenos; validación de identificadores y operadores; intento de cambiar precios/estado/propiedad; paginación y límites.
- Pruebas con MongoDB aislado y soporte de transacciones: stock y simple completos; concurrencia con el mismo pedido; competencia por últimas unidades; fallo intermedio que no deje ventas, paquetes, stock ni pedidos parciales; recuperación de resultado después de desconexión.
- Confirmar compatibilidad del ciclo normal de cancelación, edición y eliminación de entregas creadas por la API.
- Comprobar que secretos, hashes y datos ajenos no aparezcan en respuestas, actividad o documentación.
- Verificación de la pantalla en escritorio y móvil, incluidas creación/regeneración del secreto, pausa, mapeos y errores.
- Ejercitar ejemplos documentados contra el contrato real. Ejecutar pruebas con servicios aislados; no usar la base de producción ni enviar notificaciones reales.
- Entrega final con archivos cambiados, verificaciones realizadas, limitaciones y pasos concretos de habilitación. No marcar como desplegado ni probado en producción sin haberlo comprobado.
