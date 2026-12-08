import { supabase } from '../supabase';
import { chunkNumberedProductList } from '../lib/whatsappFormat';
import { getSessionUser } from '../store/authStore';

const currentUsername = () => {
  try {
    return getSessionUser()?.username || null;
  } catch {
    return null;
  }
};

const sendWhatsappTemplate = async ({ phone, template, language, parameters, headerDocument, module, recipientName }) => {
  if (!phone) return;
  const { data, error } = await supabase.functions.invoke('send-whatsapp', {
    body: { phone, template, language, parameters, headerDocument, module, recipientName, sentBy: currentUsername() },
  });
  if (error) throw error;
  if (data && data.success === false) {
    console.error("Meta API Error:", data.error);
    throw new Error(`Meta API Error: ${data.metaStatus} - ${JSON.stringify(data.error)}`);
  }
};

// Order Confirmation template:
//   Date: {{1}}
//   Namaste, {{2}}
//   Your order has been received.
//   Order Details - {{3}}
//   Total Quantity: {{4}}
//   Thank you
export const sendOrderConfirmationWhatsapp = async ({ phone, customerName, itemDetails, totalQty, orderDate }) => {
  await sendWhatsappTemplate({
    phone,
    template: 'order_confirmation',
    language: 'en',
    module: 'sales',
    recipientName: customerName,
    parameters: [
      sanitizeParam(orderDate || '-'),           // {{1}}
      sanitizeParam(customerName || 'Customer'), // {{2}}
      sanitizeParam(itemDetails || '-', false),  // {{3}}
      sanitizeParam(String(totalQty ?? '0')),    // {{4}}
    ],
  });
};

// Document Share template (header: the document itself):
//   Namaste {{1}},
//   A document has been shared with you from VPR Systems.
//   📄 Document: {{2}}
//   Please click the link above to view or download the document.
//   Thank you,
export const sendDocumentShareWhatsapp = async ({ phone, recipientName, documentName, fileUrl, fileName }) => {
  await sendWhatsappTemplate({
    phone,
    template: 'document_share',
    language: 'en',
    module: 'docs',
    recipientName,
    headerDocument: { link: fileUrl, filename: fileName || 'document.pdf' },
    parameters: [
      sanitizeParam(recipientName || 'Sir/Madam'), // {{1}}
      sanitizeParam(documentName || 'Document'),  // {{2}}
    ],
  });
};

const sanitizeParam = (str, allowLineBreaks = false) => {
  if (!str) return '-';
  let s = String(str);
  if (allowLineBreaks) {
    // Meta rejects real newlines in template params (code 132018), and WhatsApp
    // renders \u2028 as "\ufffd\ufffd" \u2014 so mark each line break with a visible separator.
    s = s.replace(/(\r\n|[\r\n])+/g, ' \ud83d\udd39 ');
  } else {
    s = s.replace(/[\r\n]/g, ' ');
  }
  return s
    // Any run of whitespace (tabs, NBSP, U+2028/2029, repeated spaces) becomes one
    // space - Meta rejects tabs/newlines and 4+ consecutive spaces (code 132018),
    // and product names pasted from Excel often hide such characters.
    .replace(/\s+/g, ' ')
    .trim() || '-';
};

export const sendPurchaseDeliveredWhatsapp = async ({ transporterName, lrNumber, date, productDetails, totalValuesStr, products }) => {
  console.log('Sending WhatsApp via sendPurchaseDeliveredWhatsapp:', { transporterName, lrNumber, date, productDetails, totalValuesStr, products });
  const details = productDetails || (Array.isArray(products) ? products.join('\n\n') : '-');
  const totals = totalValuesStr || '-';

  await sendWhatsappTemplate({
    phone: 'USE_ADMIN_SECRET', // Edge function will intercept this and use the Supabase secret
    template: 'purchase_delivered_2',
    language: 'en',
    module: 'purchase',
    parameters: [
      sanitizeParam(transporterName),
      sanitizeParam(lrNumber),
      sanitizeParam(date),
      sanitizeParam(details, true),
      sanitizeParam(totals),
    ],
  });
};

// Sales dispatch → confirmation to the customer.
// Template "dispatch_confirmation":
//   Date: {{1}} / Namaste, {{2}} / Your {{3}} lot was dispatched on {{4}}.
//   Order Details - {{5}} / Total Quantity: {{6}}
// `productEntries` are un-numbered entry strings, numbered and joined into
// one line here; a long list is split over several messages (numbering
// continues) to stay within Meta's 1024-character body limit.
// Returns the number of messages sent.
export const sendDispatchConfirmationWhatsapp = async ({ phone, date, customerName, lotQty, dispatchDate, productEntries, totalQty }) => {
  if (!phone) return 0;
  const parts = chunkNumberedProductList(productEntries, { heading: '' });
  if (parts.length === 0) return 0;
  for (const orderDetails of parts) {
    await sendWhatsappTemplate({
      phone,
      template: 'dispatch_confirmation',
      language: 'en_US',
      module: 'sales',
      recipientName: customerName,
      parameters: [
        sanitizeParam(date || '-'),                  // {{1}}
        sanitizeParam(customerName || 'Customer'),  // {{2}}
        sanitizeParam(lotQty || '-'),               // {{3}}
        sanitizeParam(dispatchDate || '-'),         // {{4}}
        sanitizeParam(orderDetails),                // {{5}} — already single-line
        sanitizeParam(totalQty || '-'),             // {{6}}
      ],
    });
  }
  return parts.length;
};

// Vendor Approval → purchase order confirmation to the vendor.
// Template "vendor_approval": Namaste {{1}}, … {{2}} … Expected Dispatch Date: {{3}}
// `productEntries` are un-numbered entry strings; they're numbered and joined
// into one line here. A long list is split over several messages (numbering
// continues) so each stays within Meta's 1024-character body limit.
// Returns the number of messages sent.
export const sendVendorApprovalWhatsapp = async ({ phone, vendorName, productEntries, dispatchDate }) => {
  if (!phone) return 0;
  const parts = chunkNumberedProductList(productEntries);
  if (parts.length === 0) return 0;
  for (const productDetails of parts) {
    await sendWhatsappTemplate({
      phone,
      template: 'vendor_approval',
      language: 'en',
      module: 'purchase',
      recipientName: vendorName,
      parameters: [
        sanitizeParam(vendorName || 'Sir'), // {{1}}
        sanitizeParam(productDetails),      // {{2}} — already single-line
        sanitizeParam(dispatchDate || '-'), // {{3}}
      ],
    });
  }
  return parts.length;
};

export const PREDEFINED_INDENT_PHONE_NUMBER = '918982185175';


