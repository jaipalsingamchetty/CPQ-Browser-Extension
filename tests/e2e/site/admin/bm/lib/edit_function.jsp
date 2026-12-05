<!doctype html>
<html><head><meta charset="utf-8"><title>Mock CPQ - Edit Function (test fixture)</title>
<link rel="stylesheet" href="/vendor/codemirror.css">
<style>body{font:14px Arial;margin:0}#bm-header{background:#1f3a5f;color:#fff;padding:10px 16px}.wrap{padding:16px}.CodeMirror{border:1px solid #999;height:360px}</style>
</head><body>
<div id="bm-header">Mock Oracle CPQ admin (test fixture) · Util Library</div>
<div class="wrap">
<label for="variableName">Variable name</label> <input id="variableName" name="variableName" value="calcDiscount">
<p>Function body</p>
<textarea id="src" name="functionBody">// calcDiscount
discount = 0;
for line in line_process {
  limits = bmql("select pct from Discount_Limits where region = $region");
  if (line.qty > 100 and region == "EMEA") {
    discount = 35;
  }
}
return discount;</textarea>
<button type="button" id="save">Save</button>
</div>
<script src="/vendor/codemirror.js"></script>
<script>
// Editor appears after page load, as in CPQ.
setTimeout(function () { window.cm = CodeMirror.fromTextArea(document.getElementById('src'), { lineNumbers: true }); }, 300);
</script>
</body></html>
