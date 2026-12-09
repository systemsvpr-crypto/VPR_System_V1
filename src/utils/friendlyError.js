import toast from 'react-hot-toast';

// Turns technical (database / network / code) error messages into plain English
// that a non-technical user can understand. Messages that are already written in
// plain English (e.g. "Quantity must be greater than zero.") are left untouched.

const GENERIC = 'Something went wrong. Please try again. If the problem continues, please contact support.';

// Maps DB table names (singular/plural) to plain-English item labels
const TABLE_LABELS = {
  products: 'product',
  godowns: 'godown',
  customers: 'customer',
  vendors: 'vendor',
  transporters: 'transporter',
  users: 'user',
  ranks: 'rank',
  product_groups: 'product group',
  product_group_members: 'product group member',
  product_group_history: 'product group rate history',
  sales_orders: 'sales order',
  sales_order_items: 'sales order item',
  dispatch_plans: 'dispatch plan',
  purchase_indents: 'purchase indent',
  purchase_indent_items: 'purchase indent item',
  purchase_deliveries: 'purchase delivery',
  purchase_delivery_godowns: 'delivery godown allocation',
  transactions: 'stock transaction',
  daily_snapshots: 'daily stock snapshot',
  godown_products: 'godown product assignment',
  freight_rates: 'freight rate',
  whatsapp_templates: 'WhatsApp template',
  whatsapp_logs: 'WhatsApp log',
  working_days: 'working day',
  locations: 'location',
  assign_from: 'Assign From entry',
};

// Plural labels for "still used in <area>" messages on delete/update FK conflicts
const TABLE_PLURAL_LABELS = {
  products: 'products',
  godowns: 'godowns',
  customers: 'customers',
  vendors: 'vendors',
  transporters: 'transporters',
  users: 'users',
  ranks: 'ranks',
  product_groups: 'product groups',
  product_group_members: 'product groups',
  product_group_history: 'rate history',
  sales_orders: 'sales orders',
  sales_order_items: 'sales orders',
  dispatch_plans: 'dispatch plans',
  purchase_indents: 'purchase indents',
  purchase_indent_items: 'purchase indents',
  purchase_deliveries: 'purchase deliveries',
  purchase_delivery_godowns: 'purchase deliveries',
  transactions: 'stock transactions',
  daily_snapshots: 'daily stock snapshots',
  godown_products: 'godown product assignments',
  freight_rates: 'freight rates',
};

// Maps DB column names to plain-English field labels
const COLUMN_LABELS = {
  product_id: 'Product',
  godown_id: 'Godown',
  approved_godown_id: 'Godown',
  customer_id: 'Customer',
  vendor_id: 'Vendor',
  transporter_id: 'Transporter',
  user_id: 'User',
  created_by: 'User',
  approved_by: 'Approving user',
  cancelled_by: 'Cancelling user',
  group_id: 'Product group',
  rank_id: 'Rank',
  order_id: 'Sales order',
  order_item_id: 'Sales order item',
  indent_id: 'Purchase indent',
  item_id: 'Indent item',
  delivery_id: 'Delivery record',
  dispatch_plan_id: 'Dispatch plan',
  plan_id: 'Dispatch plan',
  ref_txn_id: 'Referenced stock transaction',
  txn_date: 'Date',
  order_date: 'Order date',
  indent_date: 'Indent date',
  delivery_date: 'Lifting / delivery date',
  snapshot_date: 'Snapshot date',
  working_date: 'Working date',
  order_number: 'Order number',
  indent_number: 'Indent number',
  dispatch_number: 'Dispatch number',
  lifting_number: 'Lifting number',
  qty: 'Quantity',
  quantity: 'Quantity',
  received_quantity: 'Received quantity',
  unit_price: 'Unit price',
  rate: 'Rate',
  rate_with_gst: 'Rate with GST',
  rate_without_gst: 'Rate without GST',
  unit: 'Unit',
  name: 'Name',
  full_name: 'Full name',
  username: 'Username',
  password_hash: 'Password',
  email: 'Email address',
  phone_number: 'Phone number',
  group_name: 'Group name',
  rank_name: 'Rank name',
  city: 'City / Location',
  location: 'Location',
  txn_type: 'Transaction type',
  closing_stock: 'Closing stock',
  status: 'Status',
};

// Maps known unique constraint / index names directly to clear duplicate descriptions
const UNIQUE_CONSTRAINT_MAP = {
  products_name_key: 'Product name',
  products_name_uidx: 'Product name',
  users_username_key: 'Username',
  users_email_key: 'Email address',
  sales_orders_order_number_key: 'Order number',
  purchase_indents_indent_number_key: 'Indent number',
  idx_dispatch_plans_dispatch_number: 'Dispatch number',
  dispatch_plans_dispatch_number_key: 'Dispatch number',
  godown_products_godown_product_uidx: 'Product assignment to this godown',
  godowns_name_key: 'Godown name',
  customers_name_key: 'Customer name',
  vendors_name_key: 'Vendor name',
  transporters_name_key: 'Transporter name',
  product_groups_group_name_key: 'Product group name',
  ranks_rank_name_key: 'Rank name',
  working_days_working_date_key: 'Working date',
  locations_location_key: 'Location',
  assign_from_name_lower_idx: 'Assign From name',
};

const FK_SELECT_COLUMNS = new Set([
  'product_id', 'godown_id', 'approved_godown_id', 'customer_id', 'vendor_id',
  'transporter_id', 'user_id', 'group_id', 'rank_id', 'order_id', 'order_item_id',
  'indent_id', 'item_id', 'delivery_id', 'dispatch_plan_id', 'plan_id',
]);

function humanizeSnake(str) {
  if (!str) return '';
  return str
    .replace(/_id$/i, '')
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function capitalizeFirst(str) {
  if (!str) return '';
  return str.charAt(0).toUpperCase() + str.slice(1);
}

function parseUniqueError(msg, details) {
  const combined = `${msg}\n${details || ''}`;
  const constraintMatch = combined.match(/(?:unique )?(?:constraint|index)\s+"([^"]+)"/i);
  const constraintName = constraintMatch ? constraintMatch[1] : '';

  const keyMatch = combined.match(/Key\s*\(([^)]+)\)\s*=\s*\(([^)]+)\)/i);
  const keyCols = keyMatch ? keyMatch[1].split(',').map((s) => s.trim()) : [];
  const keyVal = keyMatch ? keyMatch[2].trim() : '';

  // Special multi-column / composite constraints
  if (constraintName === 'godown_products_godown_product_uidx' || (keyCols.includes('godown_id') && keyCols.includes('product_id'))) {
    return 'This product is already assigned to the selected godown.';
  }
  if (constraintName === 'daily_snapshots_pkey') {
    return 'A stock snapshot for this date, product, and godown already exists.';
  }
  if (/freight_rates/i.test(constraintName)) {
    return 'A freight rate for this transporter and city already exists.';
  }

  let what = UNIQUE_CONSTRAINT_MAP[constraintName] || '';

  if (!what && constraintName) {
    // Try stripping table prefix and _key/_uidx/_idx suffix from e.g. "customers_name_key"
    const cleaned = constraintName
      .replace(/^idx_/, '')
      .replace(/_(key|uidx|idx|unique|pkey)$/i, '');
    const tableHit = Object.keys(TABLE_LABELS)
      .sort((a, b) => b.length - a.length)
      .find((t) => cleaned.startsWith(`${t}_`) || cleaned === t);
    if (tableHit) {
      const colPart = cleaned.slice(tableHit.length).replace(/^_/, '');
      const tableLabel = capitalizeFirst(TABLE_LABELS[tableHit]);
      if (!colPart || colPart === 'name') {
        what = `${tableLabel} name`;
      } else if (COLUMN_LABELS[colPart]) {
        what = COLUMN_LABELS[colPart];
      } else {
        what = `${tableLabel} ${humanizeSnake(colPart)}`;
      }
    } else if (cleaned) {
      what = capitalizeFirst(humanizeSnake(cleaned));
    }
  }

  if (!what && keyCols.length > 0) {
    what = keyCols.map((c) => COLUMN_LABELS[c] || capitalizeFirst(humanizeSnake(c))).join(' + ');
  }

  if (what) {
    // Only show the duplicated value if it looks human-readable (not a UUID)
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(keyVal);
    if (keyVal && !isUuid && !keyVal.includes(',')) {
      return `${what} "${keyVal}" already exists. Please use a different ${what.toLowerCase()}.`;
    }
    return `This ${what.toLowerCase()} already exists. Please use a different ${what.toLowerCase()}.`;
  }

  return 'This entry already exists. Please use a different name or value.';
}

function parseForeignKeyError(msg, details) {
  const combined = `${msg}\n${details || ''}`;

  // Case 1: Delete / update blocked because other records still reference this item
  if (/update or delete on table|still referenced/i.test(combined)) {
    const srcMatch = combined.match(/update or delete on table\s+"([^"]+)"/i);
    const refTableMatch =
      combined.match(/still referenced from table\s+"([^"]+)"/i) ||
      combined.match(/violates foreign key constraint\s+"[^"]+"\s+on table\s+"([^"]+)"/i);
    const srcLabel = srcMatch ? (TABLE_LABELS[srcMatch[1]] || humanizeSnake(srcMatch[1])) : 'item';
    const refLabel = refTableMatch ? (TABLE_PLURAL_LABELS[refTableMatch[1]] || humanizeSnake(refTableMatch[1])) : 'other records';
    return `This ${srcLabel} cannot be deleted or changed because it is still used in ${refLabel}.`;
  }

  // Case 2: Insert / update references a missing / unavailable item
  let missingEntity = '';

  const notPresentMatch = combined.match(/is not present in table\s+"([^"]+)"/i);
  if (notPresentMatch) {
    const tbl = notPresentMatch[1];
    missingEntity = TABLE_LABELS[tbl] || humanizeSnake(tbl);
  }

  if (!missingEntity) {
    const keyMatch = combined.match(/Key\s*\(([^)]+)\)\s*=/i);
    if (keyMatch) {
      const col = keyMatch[1].trim();
      missingEntity = (COLUMN_LABELS[col] || humanizeSnake(col)).toLowerCase();
    }
  }

  if (!missingEntity) {
    const fkMatch = combined.match(/constraint\s+"([^"]+_fkey)"/i);
    if (fkMatch) {
      const raw = fkMatch[1].replace(/_fkey$/i, '');
      const tableHit = Object.keys(TABLE_LABELS)
        .sort((a, b) => b.length - a.length)
        .find((t) => raw.startsWith(`${t}_`));
      const col = tableHit ? raw.slice(tableHit.length + 1) : raw;
      missingEntity = (COLUMN_LABELS[col] || humanizeSnake(col)).toLowerCase();
    }
  }

  if (missingEntity) {
    return `The selected ${missingEntity} does not exist or is no longer available. Please refresh the page and select a valid ${missingEntity}.`;
  }

  return 'One of the selected items is no longer available or is not linked correctly. Please refresh the page and try again.';
}

function parseNotNullError(msg) {
  const colMatch = msg.match(/null value in column\s+"([^"]+)"/i);
  const relMatch = msg.match(/of relation\s+"([^"]+)"/i);
  const col = colMatch ? colMatch[1] : '';
  const rel = relMatch ? relMatch[1] : '';

  if (col) {
    let fieldLabel = COLUMN_LABELS[col];
    if (col === 'name' && rel && TABLE_LABELS[rel]) {
      fieldLabel = `${capitalizeFirst(TABLE_LABELS[rel])} name`;
    }
    if (!fieldLabel) {
      fieldLabel = capitalizeFirst(humanizeSnake(col));
    }
    if (FK_SELECT_COLUMNS.has(col)) {
      return `${fieldLabel} is required. Please select a ${fieldLabel.toLowerCase()}.`;
    }
    return `${fieldLabel} is required. Please fill in this field.`;
  }

  return 'Some required information is missing. Please fill in all the required fields.';
}

const RULES = [
  [/duplicate key|already exists.*(constraint|key)|unique constraint|unique_violation/i,
    (msg, details) => parseUniqueError(msg, details)],
  [/update or delete on table .* violates foreign key|still referenced|is referenced|foreign key|violates .*fkey/i,
    (msg, details) => parseForeignKeyError(msg, details)],
  [/null value in column|not-null|not_null/i,
    (msg) => parseNotNullError(msg)],
  [/check constraint|violates check/i,
    () => 'One of the values entered is not allowed. Please check the details and try again.'],
  [/invalid input (syntax|value)|invalid (uuid|date|time|number)|out of range for type|invalid_text_representation|date\/time field value/i,
    () => 'One of the values entered is not in the correct format. Please check the details and try again.'],
  [/value too long|too long for type/i,
    () => 'One of the entries is too long. Please shorten it and try again.'],
  [/numeric field overflow|integer out of range|overflow/i,
    () => 'A number entered is too large. Please check the numbers and try again.'],
  [/row-level security|permission denied|not authorized|unauthorized|forbidden|insufficient[_ ]privilege/i,
    () => "You don't have permission to do this. Please contact your administrator."],
  [/jwt|token (is )?(expired|invalid)|session (has )?(expired|not found)|refresh token|not authenticated|auth session missing/i,
    () => 'Your session has expired. Please log in again.'],
  [/failed to fetch|networkerror|network request failed|load failed|err_internet|err_network|timed? ?out|timeout|connection (refused|closed|reset)|fetch failed/i,
    () => 'Could not connect to the server. Please check your internet connection and try again.'],
  [/deadlock|could not serialize|lock timeout|too many connections|connection pool/i,
    () => 'The system is busy right now. Please wait a moment and try again.'],
  [/payload too large|request entity too large|file (is )?too large|exceeded the maximum allowed size/i,
    () => 'The file is too large. Please choose a smaller file.'],
  [/more than one row returned|multiple \(or no\) rows|json object requested|no rows|pgrst116/i,
    () => 'The requested record could not be found. Please refresh the page and try again.'],
  // Anything that still looks like code / SQL / a bug
  [/relation .* does not exist|column .* does not exist|function .* does not exist|schema cache|pgrst\d+|syntax error|sql|postgres|supabase|unexpected token|is not valid json|cannot read propert|is not a function|is not defined|is not iterable|undefined|\bnull\b.*(object|reading)|typeerror|referenceerror|rangeerror|syntaxerror|internal server error|bad gateway|service unavailable/i,
    () => GENERIC],
];

const looksTechnical = (s) =>
  /[a-z]+_[a-z_]+/.test(s) && /\b(violates|constraint|column|relation|table|schema|key)\b/i.test(s);

export function friendlyMessage(input) {
  let msg = input;
  let details = '';
  if (msg && typeof msg === 'object') {
    details = typeof msg.details === 'string' ? msg.details : '';
    msg = msg.message || msg.error_description || msg.details || '';
  }
  if (typeof msg !== 'string') return GENERIC;
  msg = msg.trim();
  if (!msg) return GENERIC;

  let friendly = null;
  for (const [re, resolver] of RULES) {
    if (re.test(msg) || (details && re.test(details))) {
      friendly = resolver(msg, details);
      break;
    }
  }
  if (!friendly && looksTechnical(msg)) friendly = GENERIC;
  if (!friendly) return msg;

  // Keep a short plain-English lead-in like "Failed to save product: <technical text>"
  const idx = msg.indexOf(': ');
  if (idx > 0 && idx < 90) {
    const prefix = msg.slice(0, idx).trim();
    const prefixIsPlain = !RULES.some(([re]) => re.test(prefix)) && !looksTechnical(prefix);
    if (prefixIsPlain) return `${prefix}. ${friendly}`;
  }
  return friendly;
}

let installed = false;
// Wraps toast.error once so every error toast in the app is shown in plain English.
export function installFriendlyToastErrors() {
  if (installed) return;
  installed = true;
  const original = toast.error.bind(toast);
  toast.error = (message, opts) => {
    const isText = typeof message === 'string' || (message && typeof message === 'object' && !message.$$typeof && 'message' in message) || message == null;
    return original(isText ? friendlyMessage(message) : message, opts);
  };
}
