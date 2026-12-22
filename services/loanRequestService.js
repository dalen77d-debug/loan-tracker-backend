const MAX_DOCUMENT_LENGTH = Math.ceil(2.1 * 1024 * 1024);
const DOCUMENT_DATA_URL = /^data:(?:image\/(?:png|jpe?g|webp)|application\/pdf);base64,[A-Za-z0-9+/]+={0,2}$/i;


function getLoanTier(amount, currency = 'USD', usdToKhrRate = 4100) {
  const usdAmount = String(currency).toUpperCase() === 'KHR'
    ? Number(amount) / Number(usdToKhrRate)
    : Number(amount);

  if (usdAmount < 500) return 1;
  if (usdAmount < 5000) return 2;
  return 3;
}

async function getUsdToKhrRate(dbQuery) {
  const result = await dbQuery(
    `SELECT er.rate
     FROM exchange_rates er
     JOIN currencies source ON source.id = er.from_currency_id
     JOIN currencies target ON target.id = er.to_currency_id
     WHERE source.code = 'USD' AND target.code = 'KHR'
       AND er.effective_date <= CURRENT_DATE
     ORDER BY er.effective_date DESC
     LIMIT 1`
  );
  const rate = Number(result.rows[0]?.rate);
  return Number.isFinite(rate) && rate > 0 ? rate : 4100;
}

function validateLoanRequest(payload, usdToKhrRate) {
  const amount = Number(payload.amount ?? payload.requested_amount);
  const currency = String(payload.currency || 'USD').toUpperCase();
  const fullName = String(payload.full_name || '').trim();
  const phoneNumber = String(payload.phone_number || '').trim();
  const reason = String(payload.reason || payload.purpose || '').trim();
  const borrowDate = String(payload.borrow_date || '').trim();
  const repaymentDate = String(payload.repayment_date || '').trim();
  const idCardNumber = String(payload.id_card_number || '').trim();
  const idCardDoc = String(payload.id_card_doc || '').trim();
  const guarantorIdCardNumber = String(payload.guarantor_id_card_number || '').trim();

  if (!fullName) return { error: 'Full name is required' };
  if (fullName.length > 255) return { error: 'Full name must be 255 characters or fewer' };
  if (!phoneNumber || phoneNumber.length > 50) return { error: 'A valid phone number is required' };
  if (!Number.isFinite(amount) || amount <= 0) return { error: 'Please enter a valid loan amount' };
  if (!['USD', 'KHR'].includes(currency)) return { error: 'Currency must be USD or KHR' };
  if (!reason) return { error: 'Loan reason is required' };
  if (reason.length > 2000) return { error: 'Loan reason must be 2000 characters or fewer' };
  if (!isDate(borrowDate) || !isDate(repaymentDate) || repaymentDate <= borrowDate) {
    return { error: 'Repayment due date must be after the borrow date' };
  }
  if (!idCardNumber && !idCardDoc) return { error: 'Borrower ID card number or document is required' };

  const tier = getLoanTier(amount, currency, usdToKhrRate);
  const documents = [
    ['Borrower ID card', idCardDoc],
    ['Birth certificate', payload.birth_certificate_doc],
    ['Collateral document', payload.collateral_doc],
    ['Guarantor ID card', payload.guarantor_id_card_doc]
  ];
  for (const [label, value] of documents) {
    if (value && (String(value).length > MAX_DOCUMENT_LENGTH || !DOCUMENT_DATA_URL.test(String(value)))) {
      return { error: `${label} must be a PNG, JPEG, WebP, or PDF upload under 10 MB` };
    }
  }

  if (tier >= 2) {
    if (!payload.birth_certificate_doc) return { error: 'Birth certificate document is required for this loan amount' };
    if (!String(payload.collateral_type || '').trim()) return { error: 'Collateral type is required for this loan amount' };
    if (!payload.collateral_doc) return { error: 'Collateral document is required for this loan amount' };
  }
  if (tier >= 3) {
    if (!String(payload.guarantor_name || '').trim()) return { error: 'Guarantor name is required for this loan amount' };
    if (String(payload.guarantor_name).trim().length > 255) return { error: 'Guarantor name must be 255 characters or fewer' };
    if (!String(payload.guarantor_phone || '').trim() || String(payload.guarantor_phone).length > 50) {
      return { error: 'A valid guarantor phone number is required' };
    }
    if (guarantorIdCardNumber.length > 100) return { error: 'Guarantor ID card number must be 100 characters or fewer' };
    if (!guarantorIdCardNumber && !payload.guarantor_id_card_doc) {
      return { error: 'Guarantor ID card number or document is required for this loan amount' };
    }
  }

  return {
    tier, amount, currency, fullName, phoneNumber, reason, borrowDate, repaymentDate,
    idCardNumber, idCardDoc, guarantorIdCardNumber
  };
}

function isDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

module.exports = { getLoanTier, getUsdToKhrRate, validateLoanRequest, MAX_DOCUMENT_LENGTH };
