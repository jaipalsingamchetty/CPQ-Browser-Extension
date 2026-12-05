<!doctype html>
<html><head><meta charset="utf-8"><title>Mock CPQ - Transaction (test fixture)</title>
<style>body{font:14px Arial;margin:0}#bm-header{background:#1f3a5f;color:#fff;padding:10px 16px}form{padding:16px;display:grid;grid-template-columns:200px 260px;gap:8px}</style></head>
<body>
<div id="bm-header">Mock Oracle CPQ (test fixture) · Transaction</div>
<form name="bmDocForm" onsubmit="return false">
  <label>Transaction ID</label><input name="transactionID_t" value="Q-1001" readonly>
  <label for="disc">Discount %</label><input id="disc" name="discountPct_t" value="0">
  <label for="region">Region</label><select id="region" name="region_t"><option>APAC</option><option>EMEA</option></select>
  <label for="cc">Customer card</label><input id="cc" name="customerCard_t" value="">
  <label for="pw">Approval password</label><input id="pw" type="password" name="approvalPwd_t" value="">
  <label>Total</label><input name="totalOneTimeNetAmount_t" value="12,400.00" readonly>
  <label>Status</label><input name="status_t" value="Created" readonly>
  <label>Approval</label><input id="approvalStatus_t" name="approvalStatus_t" value="Not submitted" readonly>
  <span></span><button type="button" name="submit" id="submit_for_approval" onclick="document.getElementById('approvalStatus_t').value='Pending: Regional Director'">Submit for approval</button>
</form>
<table class="line-item-grid"><tbody><tr><td>Line 1</td></tr><tr><td>Line 2</td></tr><tr><td>Line 3</td></tr></tbody></table>
</body></html>
