import os
import json
import hmac
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from flask import Flask, render_template, request, redirect, url_for, session, jsonify, abort, flash
from werkzeug.security import generate_password_hash, check_password_hash
from sqlalchemy import or_

from database import db
from models import User, Call

try:
    from dotenv import load_dotenv
    load_dotenv()
except ImportError:
    pass

BASE_DIR = os.path.dirname(os.path.abspath(__file__))


def load_timezone(name):
    """ZoneInfo con respaldo: en Windows sin el paquete tzdata usa UTC-4 fijo (RD no tiene horario de verano)."""
    try:
        return ZoneInfo(name)
    except Exception:
        print(f"Advertencia: zona horaria '{name}' no disponible (instala 'tzdata'); se usará UTC-4.")
        return timezone(timedelta(hours=-4), name)

app = Flask(__name__)

# Database Configuration (for MariaDB)
app.config['SQLALCHEMY_DATABASE_URI'] = os.getenv(
    'WEB_DB_URI', 'mysql+mysqlconnector://chatbot:123456@localhost/chatbot_db')
app.config['SQLALCHEMY_TRACK_MODIFICATIONS'] = False
app.config['SQLALCHEMY_ENGINE_OPTIONS'] = {'pool_pre_ping': True, 'pool_recycle': 3600}
# Una clave fija permite que las sesiones sobrevivan a reinicios; configúrala con SECRET_KEY.
app.config['SECRET_KEY'] = os.getenv('SECRET_KEY', 'ABCABC123')
app.config['SESSION_COOKIE_HTTPONLY'] = True
app.config['SESSION_COOKIE_SAMESITE'] = 'Lax'
app.config['DEBUG'] = False

db.init_app(app)

LOG_FILE = os.getenv('LOG_FILE', os.path.join(BASE_DIR, '..', 'backend', 'request_log.json'))
LOCAL_TZ = load_timezone(os.getenv('APP_TIMEZONE', 'America/Santo_Domingo'))
WHATSAPP_BOT_URL = os.getenv('WHATSAPP_BOT_URL', 'http://172.16.130.123:3000/')
INTERNAL_API_TOKEN = os.getenv('INTERNAL_API_TOKEN', '')

CALL_STATUSES = ['Pending', 'In Progress', 'Resolved']
STATUS_LABELS = {'Pending': 'Pendiente', 'In Progress': 'En progreso', 'Resolved': 'Resuelta'}
STATUS_BY_KEY = {s.lower(): s for s in CALL_STATUSES}
PER_PAGE = 20

# Nombres para mostrar de las categorías que registra el bot (el registro conserva el valor original).
CATEGORY_LABELS = {
    'Welcome': 'Saludo',
    'Welcome/Identity Prompt': 'Bienvenida / identificación',
    'Identity Prompt - Cedula Provided': 'Cédula recibida',
    'Identity Prompt - Code': 'Solicitud de código',
    'Identity Verification Success': 'Verificación exitosa',
    'Identity Verification Failed': 'Verificación fallida',
    'Identity Verification Locked': 'Verificación bloqueada',
    'Agendar Llamada - Success': 'Llamada agendada',
    'Agendar Llamada - Error': 'Error al agendar llamada',
    'OpenAI - General': 'Respuesta del asistente (IA)',
    'OpenAI - Referral': 'Sin información (IA)',
    'OpenAI - Error': 'Error del asistente (IA)',
    'Sistema Interno Help': 'Ayuda Sistema Interno',
    'Error - Sessions DB': 'Error de base de sesiones',
    'Error - Employees DB': 'Error de base de empleados',
}


def category_label(value):
    return CATEGORY_LABELS.get(value, value or 'Sin categoría')

# Create a simple list of predefined users for demonstration
PREDEFINED_USERS = {
    'bankagent1': 'bankpass123',
    'bankagent2': 'securebank',
}


def create_predefined_users():
    with app.app_context():
        db.create_all()
        for username, password in PREDEFINED_USERS.items():
            if not User.query.filter_by(username=username).first():
                db.session.add(User(username=username, password=generate_password_hash(password)))
        db.session.commit()
        print("Predefined users have been added to the database.")


def read_logs():
    """Lee el archivo de registros del chatbot; nunca lanza excepción."""
    try:
        if not os.path.exists(LOG_FILE) or os.path.getsize(LOG_FILE) == 0:
            return []
        with open(LOG_FILE, 'r', encoding='utf-8') as f:
            data = json.load(f)
    except (OSError, ValueError) as e:
        print(f"Error leyendo el archivo de registros: {e}")
        return []
    return [entry for entry in data if isinstance(entry, dict)] if isinstance(data, list) else []


def parse_log_timestamp(value):
    try:
        ts = datetime.fromisoformat(value)
    except (TypeError, ValueError):
        return None
    return ts if ts.tzinfo else ts.replace(tzinfo=LOCAL_TZ)


# --- Filtros de plantilla ---
@app.template_filter('localtime')
def localtime_filter(value, fmt='%d/%m/%Y %H:%M'):
    """Fecha UTC sin zona (BD) o ISO con zona (registros) -> texto en hora local."""
    if not value:
        return '-'
    if isinstance(value, str):
        value = parse_log_timestamp(value)
        if value is None:
            return '-'
    elif value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(LOCAL_TZ).strftime(fmt)


@app.template_filter('status_label')
def status_label_filter(value):
    return STATUS_LABELS.get(value, value or 'Pendiente')


@app.template_filter('category_label')
def category_label_filter(value):
    return category_label(value)


@app.template_filter('status_class')
def status_class_filter(value):
    return (value or 'Pending').lower().replace(' ', '-')


@app.context_processor
def inject_globals():
    return {'call_statuses': CALL_STATUSES, 'status_labels': STATUS_LABELS,
            'current_year': datetime.now(LOCAL_TZ).year}


@app.before_request
def require_login():
    allowed_routes = ['login', 'static', 'api_schedule_call']
    if request.endpoint in allowed_routes or 'logged_in' in session:
        return None
    if request.endpoint == 'get_stats':
        return jsonify({'error': 'Sesión expirada. Inicia sesión de nuevo.'}), 401
    return redirect(url_for('login'))


# --- Login and Logout ---
@app.route('/login', methods=['GET', 'POST'])
def login():
    if request.method == 'POST':
        username = (request.form.get('username') or '').strip()
        password = request.form.get('password') or ''

        user = User.query.filter_by(username=username).first() if username else None
        if user and check_password_hash(user.password, password):
            session.clear()
            session['logged_in'] = True
            session['username'] = username
            return redirect(url_for('dashboard'))
        return render_template('login.html', error='Usuario o contraseña incorrectos.', username=username), 401
    return render_template('login.html')


@app.route('/logout')
def logout():
    session.clear()
    return redirect(url_for('login'))


# --- Main Dashboard ---
@app.route('/')
def dashboard():
    kpis = {'pending': 0, 'in_progress': 0, 'resolved_today': 0, 'conversations_today': 0}
    recent_calls = []
    today_start = datetime.now(LOCAL_TZ).replace(hour=0, minute=0, second=0, microsecond=0)
    try:
        kpis['pending'] = Call.query.filter(Call.status == 'Pending').count()
        kpis['in_progress'] = Call.query.filter(Call.status == 'In Progress').count()
        utc_today = today_start.astimezone(timezone.utc).replace(tzinfo=None)
        kpis['resolved_today'] = Call.query.filter(Call.status == 'Resolved', Call.resolved_at >= utc_today).count()
        recent_calls = (Call.query.filter(Call.status != 'Resolved')
                        .order_by(Call.created_at.desc()).limit(5).all())
    except Exception as e:
        db.session.rollback()
        print(f"Error al cargar indicadores: {e}")
    for log in read_logs():
        ts = parse_log_timestamp(log.get('timestamp'))
        if ts and ts >= today_start:
            kpis['conversations_today'] += 1
    return render_template('dashboard.html', username=session.get('username', ''),
                           kpis=kpis, recent_calls=recent_calls)


# --- Call Management Module ---
@app.route('/calls')
def call_manager():
    page = max(request.args.get('page', 1, type=int) or 1, 1)
    search_query = request.args.get('q', '').strip()
    status_filter = request.args.get('status', 'all').strip().lower()
    if status_filter != 'all' and status_filter not in STATUS_BY_KEY:
        status_filter = 'all'

    try:
        query = Call.query
        if status_filter != 'all':
            query = query.filter(Call.status == STATUS_BY_KEY[status_filter])
        if search_query:
            like = f'%{search_query.lower()}%'
            query = query.filter(or_(
                Call.full_name.ilike(like),
                Call.sender_id.ilike(like),
                Call.phone.ilike(like),
                Call.resolution.ilike(like),
            ))
        calls_pagination = query.order_by(Call.created_at.desc()).paginate(
            page=page, per_page=PER_PAGE, error_out=False)
        paginated_calls = calls_pagination.items
        total_pages = calls_pagination.pages
        total_items = calls_pagination.total
    except Exception as e:
        db.session.rollback()
        print(f"Error al cargar las llamadas: {e}")
        paginated_calls, total_pages, total_items = [], 0, 0

    return render_template(
        'call_manager.html',
        calls=paginated_calls,
        page=page,
        total_pages=total_pages,
        total_items=total_items,
        search_query=search_query,
        status_filter=status_filter,
    )


@app.route('/calls/update/<int:call_id>', methods=['POST'])
def update_call_status(call_id):
    call = db.session.get(Call, call_id)
    if call is None:
        abort(404)

    new_status = request.form.get('status')
    if new_status in CALL_STATUSES:
        call.status = new_status
        if new_status == 'Resolved':
            if not call.resolved_at:
                call.resolved_at = datetime.utcnow()
        else:
            call.resolved_at = None

    resolution = request.form.get('resolution')
    if resolution is not None:
        call.resolution = resolution.strip() or None

    try:
        db.session.commit()
        flash(f'Llamada de {call.full_name} actualizada.', 'success')
    except Exception as e:
        db.session.rollback()
        print(f"Error al actualizar la llamada {call_id}: {e}")
        flash('No se pudo guardar el cambio. Inténtalo de nuevo.', 'error')

    # Conserva los filtros y la página en los que estaba el agente.
    return redirect(url_for(
        'call_manager',
        q=request.args.get('q') or None,
        status=request.args.get('status') or None,
        page=request.args.get('page', type=int) or None,
    ))


# --- Log Viewer Module ---
@app.route('/logs')
def log_viewer():
    logs = read_logs()
    page = max(request.args.get('page', 1, type=int) or 1, 1)
    search_query = request.args.get('q', '').strip()
    needle = search_query.lower()

    def field(log, key):
        value = log.get(key)
        return str(value).lower() if value is not None else ''

    if search_query:
        logs = [
            log for log in logs
            if any(needle in field(log, k) for k in ('sender_id', 'question', 'answer', 'category', 'employee_id'))
            or needle in category_label(log.get('category')).lower()
        ]

    logs.sort(key=lambda x: str(x.get('timestamp') or ''), reverse=True)

    total_items = len(logs)
    total_pages = (total_items + PER_PAGE - 1) // PER_PAGE
    if total_pages and page > total_pages:
        page = total_pages
    start = (page - 1) * PER_PAGE
    paginated_logs = logs[start:start + PER_PAGE]

    return render_template(
        'log_viewer.html',
        logs=paginated_logs,
        page=page,
        total_pages=total_pages,
        total_items=total_items,
        search_query=search_query,
    )


# --- Dashboard de Estadísticas ---
@app.route('/dashboard/stats')
def dashboard_stats():
    return render_template('dashboard_stats.html')


# --- Enlace a Whatsapp ---
@app.route('/whatsapp_link')
def whatsapp_link():
    return render_template('whatsapp_link.html', whatsapp_bot_url=WHATSAPP_BOT_URL)


def get_date_range(filter_type, start_date_str, end_date_str):
    """Rango [inicio, fin) en la zona horaria local, o (None, None) para todo el historial."""
    today = datetime.now(LOCAL_TZ).replace(hour=0, minute=0, second=0, microsecond=0)
    tomorrow = today + timedelta(days=1)
    if filter_type == 'daily':
        return today, tomorrow
    if filter_type == 'weekly':
        return tomorrow - timedelta(days=7), tomorrow
    if filter_type == 'monthly':
        return tomorrow - timedelta(days=30), tomorrow
    if filter_type == 'custom':
        start = datetime.strptime(start_date_str or '', '%Y-%m-%d').replace(tzinfo=LOCAL_TZ)
        end = datetime.strptime(end_date_str or '', '%Y-%m-%d').replace(tzinfo=LOCAL_TZ) + timedelta(days=1)
        if end <= start:
            raise ValueError('La fecha final debe ser posterior a la inicial.')
        return start, end
    return None, None


@app.route('/dashboard/statsdata', methods=['GET'])
def get_stats():
    try:
        start_date, end_date = get_date_range(
            request.args.get('filter', 'daily'),
            request.args.get('start_date'),
            request.args.get('end_date'),
        )
    except ValueError:
        return jsonify({'error': 'Rango de fechas inválido.'}), 400

    # 1. Calls data (created_at se guarda en UTC sin zona horaria)
    call_query = db.session.query(Call)
    if start_date and end_date:
        utc_start = start_date.astimezone(timezone.utc).replace(tzinfo=None)
        utc_end = end_date.astimezone(timezone.utc).replace(tzinfo=None)
        call_query = call_query.filter(Call.created_at >= utc_start, Call.created_at < utc_end)
    calls = call_query.all()

    call_status_counts = {status: 0 for status in CALL_STATUSES}
    for call in calls:
        if call.status in call_status_counts:
            call_status_counts[call.status] += 1

    # 2. Logs data
    logs = read_logs()
    if start_date and end_date:
        filtered_logs = []
        for log in logs:
            ts = parse_log_timestamp(log.get('timestamp'))
            if ts and start_date <= ts < end_date:
                filtered_logs.append(log)
    else:
        filtered_logs = logs

    log_category_counts = {}
    for log in filtered_logs:
        category = category_label(log.get('category'))
        log_category_counts[category] = log_category_counts.get(category, 0) + 1

    resolution_times = [
        (call.resolved_at - call.created_at).total_seconds()
        for call in calls
        if call.status == 'Resolved' and call.resolved_at and call.created_at
    ]
    avg_resolution_time = sum(resolution_times) / len(resolution_times) if resolution_times else 0

    return jsonify({
        'call_status_data': list(call_status_counts.values()),
        'call_status_labels': [STATUS_LABELS[s] for s in call_status_counts],
        'log_category_data': list(log_category_counts.values()),
        'log_category_labels': list(log_category_counts.keys()),
        'total_calls': len(calls),
        'total_logs': len(filtered_logs),
        'avg_resolution_time_seconds': avg_resolution_time,
    })


# --- API Endpoint for the Chatbot ---
@app.route('/api/schedule_call', methods=['POST'])
def api_schedule_call():
    if INTERNAL_API_TOKEN:
        provided = request.headers.get('X-API-Token', '')
        if not hmac.compare_digest(provided, INTERNAL_API_TOKEN):
            return jsonify({'message': 'Unauthorized'}), 401

    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify({'message': 'Invalid JSON body'}), 400

    def clean(key, max_len):
        value = data.get(key)
        return str(value).strip()[:max_len] if value is not None else ''

    sender_id = clean('sender', 200) or 'unknown'
    full_name = clean('full_name', 200)
    phone = clean('phone', 50)
    preferred_time = clean('preferred_time', 100)

    if not all([full_name, phone, preferred_time]):
        return jsonify({'message': 'Missing required fields'}), 400

    try:
        db.session.add(Call(
            sender_id=sender_id,
            full_name=full_name,
            phone=phone,
            preferred_time=preferred_time,
        ))
        db.session.commit()
    except Exception as e:
        db.session.rollback()
        print(f"Error al guardar la llamada: {e}")
        return jsonify({'message': 'Could not schedule call'}), 500

    return jsonify({'message': 'Call scheduled successfully'}), 201


if __name__ == '__main__':
    create_predefined_users()
    app.run(
        host=os.getenv('WEB_HOST', '127.0.0.1'),
        port=int(os.getenv('WEB_PORT', '8000')),
        debug=os.getenv('FLASK_DEBUG', '0') == '1',
    )
