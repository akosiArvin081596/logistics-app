<template>
  <Dialog :open="open" @update:open="onOpenChange">
    <DialogContent
      class="w-[97vw] max-w-[97vw] h-[96vh] max-h-[96vh] rounded-[14px] border-[#e8edf2] shadow-[0_8px_32px_rgba(0,0,0,0.12)] p-0 gap-0 overflow-hidden flex flex-col"
    >
      <!-- Extra right padding clears DialogContent's absolutely-positioned close X. -->
      <DialogHeader class="idp-header">
        <DialogTitle>Review invoice draft</DialogTitle>
        <DialogDescription>
          Nothing is sent yet — <strong>edit anything that's wrong</strong> and the preview re-renders, then
          <strong>Approve &amp; Create Draft</strong> saves a Gmail draft for you to review and send.
        </DialogDescription>
      </DialogHeader>

      <div class="idp-body">
        <!-- Left: attachment preview (Invoice / Rate-con / POD) -->
        <div class="idp-pdf">
          <div class="idp-tabs" role="tablist" aria-label="Attachments">
            <button
              v-for="tab in tabs"
              :key="tab.key"
              type="button"
              role="tab"
              :aria-selected="activeTab === tab.key"
              class="idp-tab"
              :class="{ 'idp-tab-active': activeTab === tab.key }"
              @click="activeTab = tab.key"
            >
              {{ tab.label }}
            </button>
          </div>
          <div class="idp-stage">
            <div v-if="activeRateconLabel" class="idp-ratecon-label" :title="activeRateconLabel">{{ activeRateconLabel }}</div>
            <!-- Reuses the rate-con caption pill rather than inventing a second
                 floating-status style: same slot, same non-interactive treatment,
                 and the two can never collide (that caption only renders on a
                 rate-con tab, this only on the invoice). -->
            <div v-else-if="activeTab === 'invoice' && (previewing || previewPending)" class="idp-ratecon-label">
              {{ previewing ? 'Updating preview…' : 'Edits not rendered yet' }}
            </div>
            <!-- ⚠️ Keyed on activeTab ONLY — deliberately NOT on the src, so a
                 re-rendered invoice swaps the document in place instead of
                 remounting. Both were measured under production conditions and
                 both are correct; in-place wins on the thing the user sees:
                 sampling every 100 ms across an edit, in-place never leaves the
                 pane empty (0/40 samples) while a remount blanks it for ~200 ms
                 before the spinner resolves.
                 ⚠️ The correctness of BOTH depends on app.config.errorHandler
                 (src/main.js) existing. vue-pdf-embed's teardown throws
                 "destroy is not a function" on every document swap; Vue routes a
                 lifecycle error to that handler and carries on, but with NO handler
                 installed the throw aborts the rest of the patch and leaves sibling
                 subtrees stale — the footer keeps a disabled Approve button and a
                 stale reason while the component's own state says otherwise, i.e.
                 the reviewer silently stops updating. Verified by removing the
                 handler and reproducing exactly that. If that handler is ever
                 narrowed, re-test this pane. -->
            <PdfZoomViewer v-if="stageSrc" :key="activeTab" :src="stageSrc" />
            <!-- The invoice tab now has a genuine empty state: a load with no
                 derivable total arrives with invoicePdfBase64:"" (the server
                 renders no $0.00 PDF), so there is nothing to show until the
                 dispatcher supplies the missing figures. -->
            <div v-else-if="activeTab === 'invoice'" class="idp-pod-fallback">
              <template v-if="previewing">
                <p>Rendering the invoice preview…</p>
              </template>
              <template v-else-if="!formValid">
                <p>No invoice preview yet — fill in the highlighted fields on the right and it will render here.</p>
                <p v-if="firstFieldError" class="idp-hint idp-hint-warn">{{ firstFieldError }}</p>
              </template>
              <template v-else-if="previewError">
                <p>{{ previewError }}</p>
              </template>
              <template v-else>
                <p>No invoice preview yet.</p>
              </template>
            </div>
            <div v-else-if="activeTab === 'email'" class="idp-email">
              <div class="idp-email-head">
                <div><span class="idp-email-k">To</span> {{ recipient || pv.to || '—' }}</div>
                <div><span class="idp-email-k">Subject</span> {{ previewSubject || '—' }}</div>
              </div>
              <!-- The message is the dispatcher's to rewrite; the signature under it
                   is not. Until they type, the box holds the message the server
                   generates for the fields on the right and follows every render;
                   once it differs, no render touches it. The text lives in `form`,
                   not in this tab's DOM, so it survives a tab switch. -->
              <div class="idp-email-card">
                <div class="idp-field">
                  <label class="idp-label" for="idp-email-body">
                    Message
                    <span v-if="edited.emailBody" class="idp-badge idp-badge-blue" data-testid="idp-email-body-edited">edited</span>
                  </label>
                  <!-- Grows with its text (.idp-email-grow), so the email reads top
                       to bottom with no scrollbar of its own. -->
                  <div class="idp-email-grow" :data-text="form.emailBody">
                    <textarea
                      id="idp-email-body"
                      ref="emailBodyInput"
                      v-model="form.emailBody"
                      data-testid="idp-email-body"
                      rows="6"
                      class="idp-input idp-email-text"
                      :class="{ 'is-invalid': !!emailBodyError, 'is-edited': edited.emailBody }"
                      :aria-invalid="!!emailBodyError"
                      :aria-describedby="emailBodyDescribedBy"
                      :disabled="approving"
                    ></textarea>
                  </div>
                  <div class="idp-notes-foot">
                    <p v-if="emailBodyError" id="idp-email-body-error" data-testid="idp-email-body-error" class="idp-hint idp-hint-warn">{{ emailBodyError }}</p>
                    <span
                      id="idp-email-body-count"
                      class="idp-hint idp-count"
                      :class="{ 'idp-count-near': emailBodyNearLimit }"
                    >{{ emailBodyCount.toLocaleString('en-US') }} / {{ INVOICE_EMAIL_BODY_MAX.toLocaleString('en-US') }}</span>
                  </div>
                  <!-- The typed text is never overwritten, so once the generated
                       message moves on (a Bison load's carries the Order #, move #
                       and PO #) the text can quote a number the PDF and the Subject
                       no longer show. Approve waits until the dispatcher takes the
                       new message or keeps theirs; the text matching it again, or
                       Reset, clears it too. -->
                  <p v-if="emailBodyDefaultChanged" id="idp-email-body-stale" data-testid="idp-email-body-stale" class="idp-hint idp-hint-warn">
                    The generated message changed after you edited it (e.g. the Order #). Check your message, or use the new one.
                    <button
                      type="button"
                      class="idp-badge idp-badge-blue"
                      data-testid="idp-email-body-use-default"
                      :disabled="approving"
                      @click="useGeneratedMessage"
                    >Use the new message</button>
                    <button
                      type="button"
                      class="idp-badge idp-badge-blue"
                      data-testid="idp-email-body-keep"
                      :disabled="approving"
                      @click="keepMyMessage"
                    >Keep my message</button>
                  </p>
                  <p v-if="edited.emailBody" id="idp-email-body-hint" class="idp-hint">
                    Sent as you wrote it. Changes on the right no longer update it — check any numbers in it.
                  </p>
                  <p v-else id="idp-email-body-hint" class="idp-hint">
                    Written from the fields on the right, and updated as they change until you edit it.
                  </p>
                </div>
                <!-- Trusted server HTML: the fixed LogisX signature, logo and
                     confidentiality notice every invoice email ends with. -->
                <div class="idp-email-signature" data-testid="idp-email-signature" v-html="emailSignatureHtml"></div>
              </div>
            </div>
            <div v-else-if="activeTab === 'pod'" class="idp-pod-fallback">
              <template v-if="podUrl">
                <p>The POD is stored in Google Drive and can't be previewed inline here.</p>
                <a :href="podUrl" target="_blank" rel="noopener" class="idp-open-link">Open POD &#8599;</a>
              </template>
              <template v-else>
                <p>No POD is attached to this load.</p>
              </template>
            </div>
          </div>
        </div>

        <!-- Right: the nine editable invoice fields, risk-descending.
             Every one of these prints on the PDF the broker receives; before
             this form only the recipient could be corrected, so a misread order
             number or a stale sheet rate had no path except "fix the source and
             re-run" — which for a delivered load in a closed month is no path. -->
        <div class="idp-meta">
          <!-- 1. Recipient email — position, badge and copy deliberately unchanged. -->
          <div class="idp-field">
            <label class="idp-label" for="idp-recipient">
              Recipient email
              <span class="idp-badge" :class="badge.cls">{{ badge.text }}</span>
            </label>
            <input
              id="idp-recipient"
              v-model="recipient"
              type="email"
              inputmode="email"
              autocomplete="off"
              class="idp-input"
              :class="{ 'is-invalid': !!(recipient && fieldErrors.recipient), 'is-edited': isEdited }"
              :aria-invalid="!!fieldErrors.recipient"
              :disabled="approving"
              placeholder="name@broker.com"
              @input="onFieldInput"
            />
            <p v-if="fieldErrors.recipient" class="idp-hint idp-hint-warn">{{ fieldErrors.recipient }}</p>
            <p v-else-if="isEdited" class="idp-hint">Edited — the draft will be addressed to this address.</p>
          </div>

          <!-- No rate-con on file. Previously this only showed as a MISSING tab,
               which reads as nothing at all — so an invoice could be approved and
               sent without the rate confirmation the broker needs to pay it. -->
          <!-- The server withheld the rate-con files from this account (viewing is
               limited to the accounts the server lists), but the draft still
               attaches them: "No rate confirmation attached" would be false here. -->
          <div v-if="rateconRestricted" class="idp-info" role="status" data-testid="idp-ratecon-restricted">
            <strong>{{ RATECON_RESTRICTED_TEXT }}</strong>
            The draft attaches {{ rateconRestrictedCount === 1 ? 'it' : `all ${rateconRestrictedCount}` }} as usual.
          </div>
          <div v-else-if="!ratecons.length" class="idp-warn" role="status">
            <strong>No rate confirmation attached.</strong>
            This load has no rate-con on file, so the draft will go out with only the
            invoice and POD. Most brokers need the rate-con to process payment — attach
            it to the load first if this one does.
          </div>

          <!-- How the attached rate-con was identified. A file matched by READING
               PDFs was inferred, not pointed at, so the reviewer is told — the
               same principle as the Order # banner below, applied to the
               riskier of the two substitutions. -->
          <div v-if="rateconInferred" class="idp-warn" role="status">
            <strong>This rate confirmation was matched by its contents.</strong>
            Its file name does not carry this load number, so it was identified by
            reading the document.
            <template v-if="rateconRestricted">Ask the owner to check it shows the right load before approving — it is attached to the email.</template>
            <template v-else>Check the Rate-con tab shows the right load before
            approving — it is attached to the email.</template>
          </div>

          <!-- The Order # silently became our own load id. This used to be a
               server-side console.log ONLY, so the field below rendered populated
               and completely ordinary, and a wrong number went to Bison AP on
               load 99000201. Say it where the person approving is looking. -->
          <div v-if="orderNumberIsFallback" class="idp-warn" role="status">
            <strong>The Order # could not be read from the rate confirmation.</strong>
            What is shown below is <em>our</em> load number, not the broker's order
            number — Bison matches payment on theirs, so an invoice sent this way is
            likely to sit unpaid. Enter the Order # and PO # from the rate con.
          </div>

          <!-- Trailer is a SAFETY check, not a presentation field, so it is not
               editable here — but approve is refused with a 409 when it mismatches,
               and Gemini is nondeterministic enough that a clean preview can still
               be followed by a refusal. Say so before anyone edits eight fields. -->
          <!-- ⚠️ The inline values are NOT <strong>: `.idp-warn strong` is
               display:block (it exists to make the leading sentence a title), so a
               <strong> mid-sentence puts every trailer number on its own line and
               strands the punctuation. .idp-mono reads better for an identifier
               anyway. -->
          <div v-if="trailerMismatch" class="idp-warn" role="status">
            <strong>Trailer numbers disagree.</strong>
            Job Tracking says <span class="idp-mono">{{ trailerMismatch.sheet || '—' }}</span>, the rate-con
            says <span class="idp-mono">{{ trailerMismatch.ratecon || '—' }}</span>. Approving will be
            refused until they agree — fix the trailer on the load. Nothing below can override it.
          </div>

          <!-- 2. Bill-To name. Deliberately NOT mirrored from Broker: the two
               legitimately diverge (the Invoice-To block is labelled from the
               recipient's domain), and a silent mirror would overwrite a
               deliberate Bill-To the instant someone fixed a typo in Broker.
               Hence an explicit one-click copy instead. -->
          <div class="idp-field">
            <label class="idp-label" for="idp-billto">
              Invoice to (name)
              <span v-if="edited.billToName" class="idp-badge idp-badge-blue">edited</span>
              <button
                v-if="canCopyBrokerToBillTo"
                type="button"
                class="idp-badge idp-badge-blue"
                :disabled="approving"
                title="Copy the broker name into this field"
                @click="copyBrokerToBillTo"
              >use broker name</button>
            </label>
            <input
              id="idp-billto"
              v-model="form.billToName"
              type="text"
              autocomplete="off"
              maxlength="80"
              class="idp-input"
              :class="{ 'is-edited': edited.billToName }"
              :disabled="approving"
              placeholder="Acme Freight"
              @input="onFieldInput"
            />
            <p v-if="!form.billToName.trim()" class="idp-hint idp-hint-warn">
              Blank — the invoice prints no name above the “Invoice To” address.
            </p>
          </div>

          <!-- 3. Broker name. -->
          <div class="idp-field">
            <label class="idp-label" for="idp-broker">
              Broker name
              <span v-if="edited.brokerName" class="idp-badge idp-badge-blue">edited</span>
            </label>
            <input
              id="idp-broker"
              v-model="form.brokerName"
              type="text"
              autocomplete="off"
              maxlength="80"
              class="idp-input"
              :class="{ 'is-edited': edited.brokerName }"
              :disabled="approving"
              placeholder="C.H. Robinson"
              @input="onFieldInput"
            />
            <!-- Which inbox the draft is addressed to, and which cover letter it
                 uses, both derive from the broker EMAIL, not this string. Editing
                 a display name must never flip the email template. -->
            <p class="idp-hint">
              Printed with the order number as the invoice's reference line. Display name only —
              it does not change which inbox the draft is addressed to.
            </p>
          </div>

          <!-- 4. Total — the highest-risk field on the form. While an advance line
               is ticked it is the LINE HAUL, read-only: the server bills the balance
               due from the rate con's or Job Tracking's figure, and a typed total
               beside a line would take the advance off twice (422
               INVOICE_LINE_HAUL_CONFLICT). -->
          <div class="idp-field">
            <label class="idp-label" for="idp-total">
              {{ linesLockTotal ? 'Line haul' : 'Total' }}
              <span class="idp-badge" :class="totalBadge.cls">{{ totalBadge.text }}</span>
            </label>
            <input
              id="idp-total"
              v-model="form.total"
              type="text"
              inputmode="decimal"
              autocomplete="off"
              class="idp-input"
              :class="{ 'is-invalid': !!(form.total && fieldErrors.total), 'is-edited': edited.total }"
              :aria-invalid="!!fieldErrors.total"
              :disabled="approving"
              :readonly="linesLockTotal"
              placeholder="3000.00"
              @input="onFieldInput"
            />
            <!-- A C.H. Robinson re-issue lower by its DVIR lines: the server's figures, one line. -->
            <p
              v-if="chrRateLine"
              class="idp-hint"
              :class="{ 'idp-hint-warn': totalConfirmNeeded && !edited.total }"
              data-testid="idp-chr-original-rate"
            >{{ chrRateLine }}</p>
            <p v-if="linesLockTotal" class="idp-hint">
              With advance lines on the invoice, the line haul comes from the rate con or Job Tracking, and the
              balance due is that less the advances. Untick the lines to type a different total.
            </p>
            <p v-if="fieldErrors.total" class="idp-hint idp-hint-warn">{{ fieldErrors.total }}</p>
            <p v-else-if="pv.needsTotal && !edited.total" class="idp-hint idp-hint-warn">
              No total could be derived from the rate-con or Job Tracking. Type the amount from the
              rate confirmation — this is the one field that has to come from you.
            </p>
            <!-- Owner decision: a corrected total is INVOICE-ONLY. Surfaced here
                 as well as at the confirm, because this is where it's decided. -->
            <p v-else-if="edited.total" class="idp-hint idp-hint-warn">
              Invoice only — Job Tracking's Payment column is <strong>not</strong> changed, so revenue,
              driver pay, investor payouts and the P&amp;L all keep reading the original figure.
            </p>
          </div>

          <!-- 5. Invoice # + invoice date. -->
          <div class="idp-row2">
            <div class="idp-field">
              <label class="idp-label" for="idp-invoiceid">
                Invoice #
                <span v-if="edited.invoiceId" class="idp-badge idp-badge-blue">edited</span>
                <span v-if="invoiceIdDiverges" class="idp-badge idp-badge-amber">not the minted # ⚠</span>
              </label>
              <input
                id="idp-invoiceid"
                v-model="form.invoiceId"
                type="text"
                autocomplete="off"
                maxlength="40"
                class="idp-input idp-mono"
                :class="{ 'is-invalid': !!(form.invoiceId && fieldErrors.invoiceId), 'is-edited': edited.invoiceId }"
                :aria-invalid="!!fieldErrors.invoiceId"
                :disabled="approving"
                @input="onFieldInput"
              />
              <p v-if="fieldErrors.invoiceId" class="idp-hint idp-hint-warn">{{ fieldErrors.invoiceId }}</p>
              <!-- The sequence is consumed on every real approve regardless, so a
                   custom number leaves the minted one burned and unused. -->
              <p v-else-if="invoiceIdDiverges" class="idp-hint idp-hint-warn">
                The next number in sequence is <strong>{{ peekedInvoiceId }}</strong>. It is still
                consumed when you approve, so this invoice will not be in sequence.
              </p>
              <p v-for="w in invoiceIdWarnings" :key="w" class="idp-hint idp-hint-warn">{{ w }}</p>
            </div>
            <div class="idp-field">
              <label class="idp-label" for="idp-invoicedate">
                Invoice date
                <span v-if="edited.invoiceDate" class="idp-badge idp-badge-blue">edited</span>
              </label>
              <!-- Bound to the server's *Iso field and sent back as YYYY-MM-DD,
                   which the server turns into MM/DD/YYYY as text. Never reformat
                   a date here through a Date: `new Date("YYYY-MM-DD")` is UTC
                   midnight, the day before anywhere west of Greenwich, so a
                   client-side "tidy-up" ships every invoice dated one day early. -->
              <input
                id="idp-invoicedate"
                v-model="form.invoiceDate"
                type="date"
                class="idp-input"
                :class="{ 'is-invalid': !!fieldErrors.invoiceDate, 'is-edited': edited.invoiceDate }"
                :aria-invalid="!!fieldErrors.invoiceDate"
                :disabled="approving"
                @change="onDateCommit"
                @blur="onDateCommit"
              />
              <p v-if="fieldErrors.invoiceDate" class="idp-hint idp-hint-warn">{{ fieldErrors.invoiceDate }}</p>
            </div>
          </div>

          <!-- 6. Order # + PO #. -->
          <div class="idp-row2">
            <div class="idp-field">
              <label class="idp-label" for="idp-order">
                Order #
                <span v-if="edited.orderNumber" class="idp-badge idp-badge-blue">edited</span>
              </label>
              <input
                id="idp-order"
                v-model="form.orderNumber"
                type="text"
                autocomplete="off"
                :maxlength="ORDER_NUMBER_MAX"
                class="idp-input idp-mono"
                :class="{ 'is-invalid': !!(form.orderNumber && fieldErrors.orderNumber), 'is-edited': edited.orderNumber }"
                :aria-invalid="!!fieldErrors.orderNumber"
                :disabled="approving"
                @input="onFieldInput"
              />
              <p v-if="fieldErrors.orderNumber" class="idp-hint idp-hint-warn">{{ fieldErrors.orderNumber }}</p>
              <p v-else-if="pv.needsOrderNumber && !form.orderNumber.trim()" class="idp-hint idp-hint-warn">
                Required — copy the broker's Order # from the rate confirmation.
              </p>
              <!-- Same owner rule as the Total: an edited Order # is invoice-only. -->
              <p v-else-if="edited.orderNumber" class="idp-hint">Invoice only — Job Tracking is not changed.</p>
            </div>
            <div class="idp-field">
              <label class="idp-label" for="idp-po">
                PO #
                <span v-if="edited.poNumber" class="idp-badge idp-badge-blue">edited</span>
              </label>
              <input
                id="idp-po"
                v-model="form.poNumber"
                type="text"
                autocomplete="off"
                maxlength="40"
                class="idp-input idp-mono"
                :class="{ 'is-invalid': !!(form.poNumber && fieldErrors.poNumber), 'is-edited': edited.poNumber }"
                :aria-invalid="!!fieldErrors.poNumber"
                :disabled="approving"
                :placeholder="pv.needsPoNumber ? 'from the rate con' : 'optional'"
                @input="onFieldInput"
              />
              <p v-if="fieldErrors.poNumber" class="idp-hint idp-hint-warn">{{ fieldErrors.poNumber }}</p>
              <!-- `|| noPoOnRatecon` keeps the box mounted after it is ticked. The
                   next preview returns needsPoNumber:false, which unmounted the
                   whole block and left the acknowledgement on with no way to
                   withdraw it short of reopening the modal. -->
              <template v-else-if="pv.needsPoNumber || noPoOnRatecon">
                <p v-if="!form.poNumber.trim() && !noPoOnRatecon" class="idp-hint idp-hint-warn">
                  Required — copy the PO # from the rate confirmation, or tick below if it has none.
                </p>
                <!-- The escape hatch. Some rate-cons carry no PO at all, and
                     without this those loads could never be invoiced again. -->
                <label class="idp-hint idp-check">
                  <input
                    v-model="noPoOnRatecon"
                    type="checkbox"
                    :disabled="approving || !!form.poNumber.trim()"
                  />
                  This rate confirmation has no PO #
                </label>
              </template>
            </div>
          </div>

          <!-- 7. Delivery date — optional, and the template already renders a blank. -->
          <div class="idp-field">
            <label class="idp-label" for="idp-delivery">
              Delivery date
              <span v-if="edited.deliveryDate" class="idp-badge idp-badge-blue">edited</span>
            </label>
            <input
              id="idp-delivery"
              v-model="form.deliveryDate"
              type="date"
              class="idp-input"
              :class="{ 'is-invalid': !!fieldErrors.deliveryDate, 'is-edited': edited.deliveryDate }"
              :aria-invalid="!!fieldErrors.deliveryDate"
              :disabled="approving"
              @change="onDateCommit"
              @blur="onDateCommit"
            />
            <p v-if="fieldErrors.deliveryDate" class="idp-hint idp-hint-warn">{{ fieldErrors.deliveryDate }}</p>
            <p v-else-if="!form.deliveryDate" class="idp-hint">Optional — left blank the invoice prints no delivery date.</p>
          </div>

          <!-- 8. Notes — optional free text, printed in a labelled "Notes" box beside
               the totals (the server leaves the box out when this is empty). Seeded
               from the load's last APPROVED draft and always sent, so an empty box
               means "no notes" rather than "reuse the last one". Invoice only, like
               the Total and the Order #; the email text does not carry it. -->
          <div class="idp-field">
            <label class="idp-label" for="idp-notes">
              Notes
              <span class="idp-label-aside">optional</span>
              <span v-if="edited.notes" class="idp-badge idp-badge-blue">edited</span>
            </label>
            <textarea
              id="idp-notes"
              v-model="form.notes"
              rows="4"
              :maxlength="NOTES_MAX"
              class="idp-input idp-textarea"
              :class="{ 'is-invalid': !!fieldErrors.notes, 'is-edited': edited.notes }"
              :aria-invalid="!!fieldErrors.notes"
              :aria-describedby="notesCarriedOver ? 'idp-notes-carried idp-notes-count idp-notes-hint' : 'idp-notes-count idp-notes-hint'"
              :disabled="approving"
              @input="onFieldInput"
            ></textarea>
            <div class="idp-notes-foot">
              <p v-if="fieldErrors.notes" class="idp-hint idp-hint-warn">{{ fieldErrors.notes }}</p>
              <!-- The same count the limit is judged on (lib/invoiceFields.js), so
                   the counter and the error can never disagree. -->
              <span
                id="idp-notes-count"
                class="idp-hint idp-count"
                :class="{ 'idp-count-near': notesNearLimit }"
              >{{ notesLength(form.notes) }} / {{ NOTES_MAX }}</span>
            </div>
            <!-- A note pre-filled from the last approved draft looks exactly like
                 one typed a moment ago, and it prints on the invoice unless it is
                 cleared. Say where it came from until the dispatcher has touched it. -->
            <p v-if="notesCarriedOver" id="idp-notes-carried" class="idp-hint idp-hint-warn">
              Carried over from this load's last approved invoice — clear it or use Reset if it no longer applies.
            </p>
            <p id="idp-notes-hint" class="idp-hint">
              Printed on the invoice under “Notes”. Invoice only — Job Tracking, revenue, pay and
              payouts are not changed.
            </p>
          </div>

          <!-- 8b. Advance lines (B20), only when the dryRun carried them
               (BROKER_INVOICE_LINES_ENABLED on). The section adds and voids lines
               through its own routes and ticks which ones print; the figures it
               shows are the server's last answer. -->
          <InvoiceAdvanceLines
            v-if="linesState"
            :load-id="loadId"
            :available="linesAvailable"
            :selected-ids="form.lineIds"
            :footnote="form.footnote"
            :footnote-default="str(seeded.footnote)"
            :summary="linesSummary"
            :error="linesError"
            :receipt-warnings="linesReceiptWarnings"
            :preview-paused-reason="linesPreviewPausedReason"
            :disabled="approving"
            @update:available="linesAvailable = $event"
            @update:selected-ids="onLinesSelect"
            @update:footnote="onFootnoteInput"
          />

          <!-- 9. Subject — read-only and taken verbatim from the server response,
               never re-derived here. The point of showing it is that the subject
               you reviewed is provably the subject that gets sent; a client-side
               reconstruction would be a second implementation free to disagree. -->
          <div class="idp-field">
            <label class="idp-label" for="idp-subject">
              Subject
              <span v-if="subjectStale" class="idp-badge idp-badge-amber">updating…</span>
            </label>
            <input
              id="idp-subject"
              class="idp-input"
              type="text"
              readonly
              tabindex="-1"
              :value="previewSubject"
              :title="previewSubject"
            />
            <p class="idp-hint">Built by the server from the fields above — not editable.</p>
          </div>

          <div v-if="previewError" class="idp-warn" role="status">
            <strong>The preview didn't refresh.</strong>
            {{ previewError }} The fields above are still what will be sent — approving re-renders
            everything server-side, so it is safe, but you won't have seen this version.
          </div>

          <div v-if="previewWarnings.length" class="idp-warn" role="status">
            <strong>Check before approving.</strong>
            <span v-for="w in previewWarnings" :key="w" style="display:block;">{{ w }}</span>
          </div>

          <div class="idp-reset-row">
            <button
              type="button"
              class="idp-btn idp-btn-ghost"
              :disabled="approving || !anyEdited"
              title="Put every field back to the value the server extracted"
              @click="resetToExtracted"
            >Reset to extracted values</button>
          </div>

          <div v-if="approveError" class="idp-error" role="alert">{{ approveError }}</div>
        </div>
      </div>

      <div class="idp-footer">
        <!-- The note doubles as the disabled-button explanation. A primary action
             that is greyed out with no stated reason reads as a broken app, and
             "you have edits nobody has rendered yet" is not guessable. The stale
             email message is one of those reasons, the last in line, and the only
             one with a test id of its own.
             Keep ONE .idp-foot-note: the e2e harness reads it as a single element. -->
        <span class="idp-foot-note" :class="{ 'idp-hint-warn': !!approveBlockedReason }">
          <span v-if="approveHeldForMessage" data-testid="idp-email-body-stale-foot">{{ approveBlockedReason }}</span>
          <template v-else>{{ approveBlockedReason || 'Saves a Gmail draft — it is never auto-sent.' }}</template>
        </span>
        <div class="idp-foot-actions">
          <button type="button" class="idp-btn idp-btn-ghost" :disabled="approving" @click="onOpenChange(false)">Cancel</button>
          <button
            type="button"
            class="idp-btn idp-btn-primary"
            :disabled="approving || !canApprove"
            @click="approve"
          >
            <span v-if="approving" class="idp-spinner" aria-hidden="true"></span>
            {{ approving ? 'Creating draft…' : 'Approve & Create Draft' }}
          </button>
        </div>
      </div>
    </DialogContent>
  </Dialog>
</template>

<script setup>
import { computed, nextTick, reactive, ref, watch, onBeforeUnmount } from 'vue'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog'
import { useApi } from '../../composables/useApi'
import PdfZoomViewer from '../shared/PdfZoomViewer.vue'
import InvoiceAdvanceLines from './InvoiceAdvanceLines.vue'
import {
  ORDER_NUMBER_MAX, orderNumberError, NOTES_MAX, notesError, notesLength,
  INVOICE_EMAIL_BODY_MAX, emailBodyLength, validateInvoiceEmailBody,
} from '../../lib/invoiceFields'
import { footnoteDefaultFor } from '../../lib/invoiceLines'
import { RATECON_RESTRICTED_TEXT } from '../../lib/rateConView'
import { isMaybeSaved } from '../../lib/factoringStatus'
import { isReissueRefusal, reissuePrompt, reissueBody } from '../../lib/autoInvoiceStatus'
import { originalRateLine } from '../../lib/chrOriginalRate.js'

const props = defineProps({
  open: { type: Boolean, default: false },
  loadId: { type: String, default: '' },
  // The dryRun response from POST /api/loads/:loadId/draft-invoice?dryRun=1.
  preview: { type: Object, default: () => ({}) },
  // POD row's drive_url: a same-origin /uploads/... path OR a Google Drive link.
  podUrl: { type: String, default: null },
  // True when an official draft already exists for this load (opened via
  // "Review"); re-approving mints a second draft, so gate it behind a confirm.
  alreadyDrafted: { type: Boolean, default: false },
  // The page's check at Approve, before anything is made (while automatic drafts
  // are on): resolves { go, asked }. go false stops; asked means it already put a
  // question, so the confirm above isn't asked as well.
  beforeApprove: { type: Function, default: null },
})

const emit = defineEmits(['update:open', 'approved'])

const api = useApi()

// Invoice gen + IMAP draft can be slow; match RateConReviewModal's create timeout.
const APPROVE_TIMEOUT_MS = 60000
// The preview route does no Sheets / Gemini / Drive work — only buildInvoiceHtml
// + renderHtmlToPdf — but Puppeteer runs `waitUntil: networkidle0` against a
// template that still links a remote Google Font, so a blocked-egress render
// waits out its own 30s timeout. 45s leaves room for that without letting a
// wedged render hold the "approve is disabled" state open indefinitely.
const PREVIEW_TIMEOUT_MS = 45000
// Long enough that typing "3,000.00" is one render, not six.
const PREVIEW_DEBOUNCE_MS = 600

const pv = computed(() => props.preview || {})

// --- Validation ---------------------------------------------------------------
// These mirror the server's parseInvoiceOverrides rules. They are a courtesy, not
// the guard — the server re-validates everything — but they are what stops a
// doomed body costing a Chromium render, and what lets a field say WHY it's wrong.
// The Order # rule, the Notes limit and the email message's rule live in
// lib/invoiceFields.js, where scripts/test-invoice-fields-client.mjs pins them
// to server.js.
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,39}$/
// PO # only. Order # has its own, wider rule (ORDER_NUMBER_RE).
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9 ._/#-]{0,39}$/
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/
// A FORMAT gate, deliberately ahead of any parse: the server's parseMoney is a
// mangler rather than a validator (it strips everything outside [0-9.-], so
// "12abc34" becomes 1234 and sails through a `> 0` check). Same shape here so the
// client and the server agree about what a money string is.
const MONEY_RE = /^\$?\s*(\d{1,3}(,\d{3})*|\d+)(\.\d{1,2})?$/
// 0.01, not "> 0": formatMoney(0.001) prints "$0.00" — a positive number that
// renders as zero, which would walk straight past the never-draft-a-$0.00 rule.
const TOTAL_MIN = 0.01
const TOTAL_MAX = 1000000
// The Notes counter turns amber this close to the limit.
const NOTES_WARN_AT = NOTES_MAX - 50
// The email message's counter, over the same last tenth of its limit.
const EMAIL_BODY_WARN_AT = INVOICE_EMAIL_BODY_MAX - 500
// The server's field refusals of the typed message (400, field "emailBody").
const EMAIL_BODY_REFUSALS = new Set(['INVOICE_EMAIL_BODY_INVALID', 'INVOICE_EMAIL_BODY_TOO_LONG', 'INVOICE_EMAIL_BODY_EMPTY'])

const str = (v) => (v == null ? '' : String(v))
// An <input type="date"> silently discards anything that isn't YYYY-MM-DD, so a
// malformed server date would display blank while the model still held it — and
// then get sent. Normalise to "" instead, which is a value the server accepts and
// the template renders as absent, rather than shipping an unparseable string that
// buildInvoiceHtml would print verbatim onto the broker's invoice.
const isoDate = (v) => (ISO_DATE_RE.test(str(v)) ? str(v) : '')
// A <textarea> hands back every line break as \n, so the generated message is
// kept that way too: a \r\n baseline would read as "edited" the moment anyone
// typed a character into the box and deleted it again.
const emailBodyText = (v) => str(v).replace(/\r\n?/g, '\n')
function moneyValue(s) {
  const t = str(s).replace(/[$,\s]/g, '')
  if (!t) return null
  const n = Number(t)
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : NaN
}
function fmtMoney(n) {
  return Number.isFinite(n) ? n.toLocaleString('en-US', { style: 'currency', currency: 'USD' }) : ''
}

// --- Recipient + source badge -----------------------------------------------
const recipient = ref('')
// The address the backend resolved (what we compare against to detect an edit).
const originalTo = computed(() => (pv.value.to || pv.value.documentsEmail || '').trim())
const isEdited = computed(() => recipient.value.trim() !== originalTo.value)
const recipientValid = computed(() => /\S+@\S+\.\S+/.test(recipient.value.trim()))
const badge = computed(() => {
  // A user edit always wins — it's a manual override regardless of the source.
  if (isEdited.value && recipient.value.trim()) return { text: 'manual', cls: 'idp-badge-blue' }
  const src = pv.value.documentsEmailSource
  if (src === 'ratecon') return { text: 'from rate-con ✓', cls: 'idp-badge-green' }
  if (src === 'default') return { text: 'default — please verify ⚠', cls: 'idp-badge-amber' }
  return { text: 'manual', cls: 'idp-badge-blue' }
})

// --- The editable invoice fields --------------------------------------------
// One reactive object for the nine overridable fields and the email message,
// plus a frozen snapshot of what the server extracted. The snapshot is what
// "edited" and "Reset" compare against — not props.preview, which must stay the
// untouched server response. The one field whose snapshot moves is emailBody:
// its baseline is the message generated for the fields as they are NOW, so every
// render replaces it (adoptEmailMessage).
// lineIds and footnote are the advance lines' (B20): empty, and never sent,
// unless the dryRun carried `invoiceLines`.
const EMPTY_FORM = () => ({
  billToName: '', brokerName: '', total: '',
  invoiceId: '', invoiceDate: '', orderNumber: '', poNumber: '', deliveryDate: '',
  notes: '', emailBody: '', lineIds: [], footnote: '',
})
const form = reactive(EMPTY_FORM())
const seeded = ref(EMPTY_FORM())
// The number the server would mint next. Captured at open and NOT refreshed from
// each preview response: re-reading it per render would make the amber "not the
// minted #" badge blink on and off as other dispatchers approve their own drafts.
const peekedInvoiceId = ref('')
// Bison-ness as the dryRun derived it FROM THE SHEET's broker email. Pinned, never
// re-derived here, and preview-only — see the note in buildOverrideBody().
const pinnedIsBison = ref(null)
// Raw Number, kept for the edited-total confirm. The formatted `pv.total` string
// is display only — reparsing our own formatting is how a factor-of-1000 error
// reaches an invoice.
const seededTotalAmount = computed(() => {
  const n = Number(pv.value.totalAmount)
  return Number.isFinite(n) ? n : null
})

function seedForm() {
  const p = pv.value
  const t = Number(p.totalAmount)
  // Advance lines (B20), only when the dryRun carried them: the lines it
  // printed, and the footnote the server wrote for them.
  const lines = p.invoiceLines && typeof p.invoiceLines === 'object' ? p.invoiceLines : null
  const next = {
    billToName: str(p.billToName),
    brokerName: str(p.brokerName),
    // From the RAW totalAmount, never the formatted `pv.total`.
    total: Number.isFinite(t) && t > 0 ? t.toFixed(2) : '',
    invoiceId: str(p.invoiceId || p.peekedInvoiceId),
    // The *Iso fields exist so <input type="date"> binds directly: no client
    // reparsing, and therefore no way to reintroduce the ISO off-by-one day.
    invoiceDate: isoDate(p.invoiceDateIso),
    orderNumber: str(p.orderNumber),
    poNumber: str(p.poNumber),
    deliveryDate: isoDate(p.deliveryDateIso),
    // The note from this load's last APPROVED draft ("" when none). The dryRun
    // PDF on the left was already rendered with it, so seeding the box from it
    // keeps what you see the thing that is sent.
    notes: str(p.notes),
    // The message generated for exactly these values — which is also why Reset,
    // putting the fields back to them, puts the message back to this.
    emailBody: emailBodyText(p.emailBodyDefault),
    lineIds: lines && Array.isArray(lines.selectedIds) ? lines.selectedIds.filter((id) => Number.isInteger(id)) : [],
    footnote: str(lines && lines.summary ? lines.summary.footnoteDefault : ''),
  }
  Object.assign(form, next)
  seeded.value = { ...next }
  recipient.value = originalTo.value
  peekedInvoiceId.value = str(p.peekedInvoiceId)
  // Strict boolean only. Anything else stays null so the field is omitted and the
  // server falls back to deriving it — see buildOverrideBody().
  pinnedIsBison.value = typeof p.isBison === 'boolean' ? p.isBison : null
}

const edited = computed(() => {
  const s = seeded.value
  return {
    billToName: form.billToName.trim() !== str(s.billToName).trim(),
    brokerName: form.brokerName.trim() !== str(s.brokerName).trim(),
    // Compared by VALUE, so "3000.00" and "3,000.00" are not an edit.
    total: moneyValue(form.total) !== moneyValue(s.total),
    invoiceId: form.invoiceId.trim() !== str(s.invoiceId).trim(),
    invoiceDate: form.invoiceDate !== str(s.invoiceDate),
    orderNumber: form.orderNumber.trim() !== str(s.orderNumber).trim(),
    poNumber: form.poNumber.trim() !== str(s.poNumber).trim(),
    deliveryDate: form.deliveryDate !== str(s.deliveryDate),
    notes: form.notes.trim() !== str(s.notes).trim(),
    // Against the message generated for the CURRENT fields, so this reads
    // "differs from what the server would write" — the badge, and the one case
    // approve sends the text.
    emailBody: str(form.emailBody).trim() !== str(s.emailBody).trim(),
    // Against the footnote the server wrote for the lines ticked NOW (it moves
    // with every render, adoptLines), so an untouched footnote follows them.
    footnote: str(form.footnote).trim() !== str(s.footnote).trim(),
  }
})
// A note counts even when it is unedited: one carried over from the last
// approved draft is not an "extracted value", and Reset is how it is cleared.
const anyEdited = computed(
  () => isEdited.value || Object.values(edited.value).some(Boolean) || !!form.notes.trim(),
)
// The box still holds the note the dryRun seeded from the last approved draft.
// Off the moment it is edited or cleared (either is an edit against the seed),
// and after Reset, which empties the seed as well as the box.
const notesCarriedOver = computed(() => !!str(seeded.value.notes).trim() && !edited.value.notes)

const fieldErrors = computed(() => {
  const e = {}
  if (!recipient.value.trim()) e.recipient = 'A recipient is required before approving.'
  else if (!recipientValid.value) e.recipient = "That doesn't look like a valid email."

  const id = form.invoiceId.trim()
  if (!id) e.invoiceId = 'An invoice number is required.'
  else if (!ID_RE.test(id)) e.invoiceId = 'Letters, numbers and . _ / - only, 40 characters max.'

  if (!ISO_DATE_RE.test(form.invoiceDate)) e.invoiceDate = 'Pick an invoice date.'

  // Required, and wider than PO #: a dispatcher's short note ("9900310-$700 ADV")
  // belongs on this line. The rule and its wording are in lib/invoiceFields.js.
  const ordErr = orderNumberError(form.orderNumber)
  if (ordErr) e.orderNumber = ordErr

  const po = form.poNumber.trim()
  if (po && !REF_RE.test(po)) e.poNumber = 'Letters, numbers, spaces and . _ / # - only, 40 max.'

  if (form.deliveryDate && !ISO_DATE_RE.test(form.deliveryDate)) {
    e.deliveryDate = 'Enter a valid delivery date, or clear it.'
  }

  const notesErr = notesError(form.notes)
  if (notesErr) e.notes = notesErr

  const t = form.total.trim()
  if (!t) e.total = 'An amount is required — an invoice is never drafted at $0.00.'
  else if (!MONEY_RE.test(t)) e.total = 'Enter a plain amount, e.g. 3000.00 or 3,000.00.'
  else {
    const n = moneyValue(t)
    if (!(n >= TOTAL_MIN && n <= TOTAL_MAX)) e.total = 'Must be between $0.01 and $1,000,000.00.'
  }
  return e
})
const formValid = computed(() => Object.keys(fieldErrors.value).length === 0)
// Reported in the order the fields appear, so "the first thing wrong" is the
// first thing you'd reach scrolling down.
const FIELD_ORDER = ['recipient', 'billToName', 'brokerName', 'total', 'invoiceId', 'invoiceDate', 'orderNumber', 'poNumber', 'deliveryDate', 'notes']
const notesNearLimit = computed(() => notesLength(form.notes) >= NOTES_WARN_AT)
const firstFieldError = computed(() => {
  for (const k of FIELD_ORDER) if (fieldErrors.value[k]) return fieldErrors.value[k]
  return ''
})

// The message box, focused when the server refuses what was typed in it.
const emailBodyInput = ref(null)
// The server's refusal of exactly this text ({ text, message }), shown until the
// text changes: sending the same text again would only be refused again.
const emailBodyRefusal = ref(null)
const emailBodyCount = computed(() => emailBodyLength(form.emailBody))
const emailBodyNearLimit = computed(() => emailBodyCount.value >= EMAIL_BODY_WARN_AT)
// The email message is judged apart from fieldErrors on purpose: formValid is
// also the gate on every preview render, and previews never carry the message,
// so an emptied message must block the approve, never the invoice render. Only
// an EDITED message is judged — an unedited one is not sent at all.
const emailBodyError = computed(() => {
  if (!edited.value.emailBody) return ''
  const own = validateInvoiceEmailBody(form.emailBody)
  if (own) return own
  const r = emailBodyRefusal.value
  return r && r.text === form.emailBody ? r.message : ''
})
// The generated message the typed text is judged against: the one standing when
// the text first differed from it, null while the box is unedited. Only typing
// can make the box differ — every other write sets the text and its baseline
// together — so this is the message the dispatcher's editing started from, until
// "Keep my message" moves it on (keepMyMessage).
const emailBodyEditBase = ref(null)
function trackEmailBodyEditBase(isEdited) {
  emailBodyEditBase.value = isEdited ? str(seeded.value.emailBody) : null
}
watch(() => edited.value.emailBody, trackEmailBodyEditBase)
// The typed text is kept, but the message it was edited from has since been
// regenerated differently, because a field on the right changed. Approve waits
// until the dispatcher says which one goes out.
const emailBodyDefaultChanged = computed(
  () => edited.value.emailBody && emailBodyEditBase.value != null
    && emailBodyEditBase.value.trim() !== str(seeded.value.emailBody).trim(),
)
const emailBodyDescribedBy = computed(() => [
  emailBodyError.value && 'idp-email-body-error',
  emailBodyDefaultChanged.value && 'idp-email-body-stale',
  'idp-email-body-count',
  'idp-email-body-hint',
].filter(Boolean).join(' '))

const TOTAL_SOURCE_LABEL = {
  ratecon: 'from the rate-con',
  sheet: "from Job Tracking's Payment column",
  manual: 'entered manually',
  'sheet-dvir': "from Job Tracking's Payment, the original rate",
}
// The server's C.H. Robinson original-rate line, and whether its total waits for a typed one
// (the approve is refused until then; the dryRun leaves the box empty for it).
const chrRateLine = computed(() => originalRateLine(pv.value.chrOriginalRate))
const totalConfirmNeeded = computed(() => pv.value.needsTotalConfirm === true)
const totalBadge = computed(() => {
  if (edited.value.total) return { text: 'manual', cls: 'idp-badge-blue' }
  if (totalConfirmNeeded.value) return { text: 'type the total ⚠', cls: 'idp-badge-amber' }
  const src = pv.value.totalSource
  if (src === 'sheet-dvir') return { text: 'original rate ✓', cls: 'idp-badge-green' }
  if (src === 'ratecon') return { text: 'from rate-con ✓', cls: 'idp-badge-green' }
  if (src === 'sheet') return { text: 'from Job Tracking', cls: 'idp-badge-blue' }
  return { text: 'not found — enter the amount ⚠', cls: 'idp-badge-amber' }
})

const invoiceIdDiverges = computed(
  () => !!peekedInvoiceId.value && form.invoiceId.trim() !== peekedInvoiceId.value,
)
// The invoice-number collision comes back in the free-text warnings[] array, and
// it is the one warning that belongs beside a specific field. Matched loosely on
// purpose — and every warning is ALSO rendered in the block below, so one this
// pattern doesn't recognise is surfaced rather than swallowed.
const INVOICE_COLLISION_RE = /invoice/i
const INVOICE_COLLISION_HINT_RE = /already|exist|duplicat|collision|in use|reuse|taken/i
const invoiceIdWarnings = computed(() =>
  previewWarnings.value.filter(
    (w) => INVOICE_COLLISION_RE.test(str(w)) && INVOICE_COLLISION_HINT_RE.test(str(w)),
  ),
)

// Trailer is echoed by the dryRun so the mismatch can be shown BEFORE eight
// fields are edited — the 409 fires on approve, and Gemini being nondeterministic
// means a clean preview is no guarantee.
const trailerMismatch = computed(() => {
  const tc = pv.value.trailerCheck
  return tc && tc.ok === false ? tc : null
})

const canCopyBrokerToBillTo = computed(
  () => !!form.brokerName.trim() && form.brokerName.trim() !== form.billToName.trim(),
)
function copyBrokerToBillTo() {
  form.billToName = form.brokerName.trim()
  schedulePreview()
}

// --- Advance lines (B20) ------------------------------------------------------
// Only when the dryRun carried `invoiceLines` (BROKER_INVOICE_LINES_ENABLED on);
// otherwise nothing here shows, and buildOverrideBody() sends nothing new. The
// server owns every figure: linesSummary is its last answer (the dryRun's, then
// each preview's), shown as given. Nothing in this file adds or subtracts money.
const linesState = computed(() => (pv.value.invoiceLines && typeof pv.value.invoiceLines === 'object' ? pv.value.invoiceLines : null))
const linesAvailable = ref([])
const linesSummary = ref(null)
const linesError = ref(null)
const linesReceiptWarnings = ref([])
// The preview's refusals of the ticked lines, shown in the lines section too.
const LINES_REFUSALS = new Set([
  'INVOICE_LINE_INVALID', 'INVOICE_LINE_HAUL_CONFLICT', 'INVOICE_BALANCE_INVALID',
  'INVOICE_LINE_IDS_INVALID', 'INVOICE_FOOTNOTE_INVALID', 'INVOICE_FOOTNOTE_TOO_LONG',
])
// Not while a held original rate waits for a typed total: its seed is empty, so a lock would leave
// nothing to approve (a typed total equal to the line haul is accepted beside the lines).
const linesLockTotal = computed(() => !!linesState.value && form.lineIds.length > 0 && !totalConfirmNeeded.value)
// The live preview's own gate. Flag off it is formValid, exactly as before. With
// advance lines on, a recipient nobody has typed yet does not hold the preview
// back (a replica or staging names no AP inbox, so its dryRun often has none,
// and the lines' figures only ever come from a preview): the preview sends
// nothing and leaves a blank recipient out of its body, while the approve still
// requires one (canApprove reads formValid).
const previewFormValid = computed(() => {
  if (formValid.value) return true
  if (!linesState.value || recipient.value.trim()) return false
  return Object.keys(fieldErrors.value).every((k) => k === 'recipient')
})
// What holds the preview back, for the lines section ('' while it can run).
const linesPreviewPausedReason = computed(() => {
  if (!linesState.value || previewFormValid.value) return ''
  for (const k of FIELD_ORDER) if (k !== 'recipient' && fieldErrors.value[k]) return fieldErrors.value[k]
  return firstFieldError.value
})

// A line ticked or unticked. While any is ticked the Total is the line haul the
// dryRun derived, so a typed total is put back before the render. An untouched
// footnote shows the documented default for the lines now ticked at once; the
// preview's answer then brings the server's own (adoptLines). A changed
// selection drops the last answer's figures, which were for other lines: until
// the server answers, the section says the figures are coming, or why the
// preview is paused.
function onLinesSelect(ids) {
  const picked = Array.isArray(ids) ? ids.slice() : []
  if (picked.join(',') !== form.lineIds.join(',')) linesSummary.value = null
  form.lineIds = picked
  if (form.lineIds.length && !totalConfirmNeeded.value) form.total = str(seeded.value.total)
  if (!edited.value.footnote) {
    const ticked = form.lineIds.map((id) => linesAvailable.value.find((l) => l && l.id === id)).filter(Boolean)
    const footnote = footnoteDefaultFor(ticked)
    form.footnote = footnote
    seeded.value = { ...seeded.value, footnote }
  }
  schedulePreview({ immediate: true })
}
function onFootnoteInput(value) {
  form.footnote = str(value)
  schedulePreview()
}
// A voided line never stays ticked, whatever ticked it (the void itself, or
// Reset putting back the dryRun's selection).
watch([linesAvailable, () => form.lineIds], () => {
  if (!linesState.value) return
  const active = new Set(linesAvailable.value.filter((l) => l && !l.voided).map((l) => l.id))
  const kept = form.lineIds.filter((id) => active.has(id))
  if (kept.length !== form.lineIds.length) onLinesSelect(kept)
})
// A render's figures for the ticked lines, and the footnote the server wrote for
// them: an untouched footnote takes the new one, a typed one is kept.
function adoptLines(r) {
  if (!linesState.value) return
  const s = r && r.invoiceLines && r.invoiceLines.summary ? r.invoiceLines.summary : null
  linesSummary.value = s
  linesError.value = null
  const next = s ? str(s.footnoteDefault) : ''
  if (!edited.value.footnote) form.footnote = next
  seeded.value = { ...seeded.value, footnote: next }
}

// --- Attachment tabs + PDF blob URLs ----------------------------------------
const activeTab = ref('invoice')
// All rate-con files for this load. A load often has more than one (the original
// + a "Re:" reply / signed scan), and the billing email may live on only ONE of
// them — so show every file, not just the primary. Falls back to the single
// legacy field so an older cached dryRun response still previews. { base64, label, source }.
const ratecons = computed(() => {
  const list = Array.isArray(pv.value.ratecons) ? pv.value.ratecons.filter((rc) => rc && rc.base64) : []
  if (list.length) return list
  return pv.value.rateconPdfBase64 ? [{ base64: pv.value.rateconPdfBase64, label: 'Rate-con', source: '' }] : []
})
// The server sends no rate-con bytes to an account outside its viewer list,
// only rateconRestricted and how many files the draft attaches (rateconCount).
// No tabs then, and the restricted note instead of "No rate confirmation
// attached" — unless there is truly none (count 0), when that warning is right.
const rateconRestrictedCount = computed(() => {
  const n = Number(pv.value.rateconCount)
  return Number.isInteger(n) && n > 0 ? n : 0
})
const rateconRestricted = computed(() => pv.value.rateconRestricted === true && rateconRestrictedCount.value > 0)
// The tab shows whenever there is a generated message to start from. Its
// baseline is only ever replaced by another non-empty message
// (adoptEmailMessage), so the tab can never disappear under the cursor.
const hasEmail = computed(() => !!str(seeded.value.emailBody).trim())
const tabs = computed(() => {
  const t = [{ key: 'invoice', label: 'Invoice' }]
  // One tab per rate-con file; numbered only when there's more than one.
  ratecons.value.forEach((rc, i) => {
    t.push({ key: `ratecon:${i}`, label: ratecons.value.length > 1 ? `Rate-con ${i + 1}` : 'Rate-con' })
  })
  t.push({ key: 'pod', label: 'POD' })
  if (hasEmail.value) t.push({ key: 'email', label: 'Email message' })
  return t
})
// Index of the rate-con file the active tab points at, or -1 when not on one.
const rateconIndex = computed(() => (activeTab.value.startsWith('ratecon:') ? Number(activeTab.value.split(':')[1]) : -1))
// Filename caption over the PDF — only worth showing when there are several files.
const activeRateconLabel = computed(() => {
  const rc = rateconIndex.value >= 0 ? ratecons.value[rateconIndex.value] : null
  return ratecons.value.length > 1 && rc ? rc.label : ''
})
const podSameOrigin = computed(() => !!(props.podUrl && props.podUrl.startsWith('/uploads')))
const stageSrc = computed(() => {
  if (activeTab.value === 'invoice') return invoiceUrl.value
  if (rateconIndex.value >= 0) return rateconUrls.value[rateconIndex.value] || ''
  if (activeTab.value === 'pod') return podSameOrigin.value ? props.podUrl : ''
  return ''
})

// Object URLs must be revoked to avoid leaks — PdfZoomViewer needs a real URL
// (its fallback renders a raw data: URI as a plain link), so we decode the
// base64 to bytes and wrap in a Blob. Mirrors DocumentUpload.vue's PDF preview.
const invoiceUrl = ref('')
const rateconUrls = ref([]) // parallel to ratecons.value
let invoiceBlobUrl = null   // the URL currently bound to the viewer
let invoiceBlobPrev = null  // the one before it, kept alive exactly one generation
let rateconBlobUrls = []

function b64ToBlobUrl(b64) {
  if (!b64) return ''
  try {
    const bin = atob(b64)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }))
  } catch {
    return ''
  }
}

// Swap in a freshly rendered invoice. Two hazards, and they pull in opposite
// directions: assigning a new URL without revoking the old one leaks ~50-200 KB
// per render, but revoking SYNCHRONOUSLY can kill a fetch that is still running —
// PdfZoomViewer watches props.src and re-fetches, so a revoked URL lands it on
// .pz-status-fail, whose "Open PDF" link then points at the dead URL too. So hold
// ONE generation: revoke the older one, demote current -> prev, install next.
// Bounded at 2 live object URLs however many renders happen.
//
// This deliberately does NOT go through buildBlobs(), which revokes the rate-con
// blobs as well and would re-decode every rate-con PDF on every keystroke.
function setInvoicePdf(b64) {
  const next = b64ToBlobUrl(b64)
  if (invoiceBlobPrev) URL.revokeObjectURL(invoiceBlobPrev)
  invoiceBlobPrev = invoiceBlobUrl
  invoiceBlobUrl = next
  invoiceUrl.value = next || ''
}

function revokeBlobs() {
  // Cancel first. A response landing after this point would mint a fresh object
  // URL into a world where nothing is left to revoke it, and re-point the viewer
  // at a document the dispatcher has already closed.
  cancelPreview()
  if (invoiceBlobUrl) { URL.revokeObjectURL(invoiceBlobUrl); invoiceBlobUrl = null }
  if (invoiceBlobPrev) { URL.revokeObjectURL(invoiceBlobPrev); invoiceBlobPrev = null }
  rateconBlobUrls.forEach((u) => { if (u) URL.revokeObjectURL(u) })
  rateconBlobUrls = []
  invoiceUrl.value = ''
  rateconUrls.value = []
}

function buildBlobs() {
  revokeBlobs()
  setInvoicePdf(pv.value.invoicePdfBase64)
  rateconBlobUrls = ratecons.value.map((rc) => b64ToBlobUrl(rc.base64))
  rateconUrls.value = rateconBlobUrls.slice()
}

// --- Live preview render ------------------------------------------------------
// POST /api/loads/:loadId/invoice-preview re-renders the PDF, subject and cover
// note from whatever is currently in the form. It touches no Sheets, no Gemini,
// no Drive and writes nothing — which is why it can be fired on a debounce at all.
const previewing = ref(false)     // a render is in flight
const previewPending = ref(false) // edits exist that no render has covered yet
const previewError = ref('')
const previewWarnings = ref([])
const previewSubject = ref('')
// The fixed signature block under the email message (trusted server HTML).
const emailSignatureHtml = ref('')
let previewSeq = 0
let previewTimer = null
let previewAbort = null

// Tabs whose content IS the preview output. Auto-rendering only while one of them
// is on screen keeps a Chromium render off the POD / rate-con tabs, where nobody
// would see it — and it is the mitigation for PdfZoomViewer's src watcher calling
// reset(): the zoom and pan you set are only thrown away on the tab where you can
// actually see what changed. A render deferred this way stays `previewPending`,
// which blocks approve and says so, and is flushed by the watcher below.
const PREVIEW_TABS = new Set(['invoice', 'email'])
const previewTabActive = computed(() => PREVIEW_TABS.has(activeTab.value))
const subjectStale = computed(() => previewing.value || previewPending.value)

function cancelPreview() {
  if (previewTimer) { clearTimeout(previewTimer); previewTimer = null }
  previewPending.value = false
  // Bump the sequence as well as aborting: an abort races, and a response already
  // decoded on the wire must still be recognised as superseded.
  previewSeq++
  if (previewAbort) { previewAbort.abort(); previewAbort = null }
  previewing.value = false
}

function schedulePreview({ immediate = false } = {}) {
  if (previewTimer) { clearTimeout(previewTimer); previewTimer = null }
  if (!props.open) return
  // Never spend a render on a body the server will refuse.
  if (!previewFormValid.value) { previewPending.value = false; return }
  previewPending.value = true
  if (immediate) { runPreview(); return }
  previewTimer = setTimeout(runPreview, PREVIEW_DEBOUNCE_MS)
}

async function runPreview() {
  if (previewTimer) { clearTimeout(previewTimer); previewTimer = null }
  if (!props.open || !previewFormValid.value) { previewPending.value = false; return }
  if (!previewTabActive.value) return // stays pending; flushed on tab activation
  previewPending.value = false

  // BOTH stale guards, deliberately. previewSeq drops a slow response a newer
  // request has already superseded; the AbortController additionally cancels the
  // older render server-side, where INVOICE_PREVIEW_MAX_INFLIGHT is 2 — leaving
  // two abandoned Chromium pages running would starve the render being waited on.
  if (previewAbort) previewAbort.abort()
  const ctrl = new AbortController()
  previewAbort = ctrl
  const seq = ++previewSeq
  previewing.value = true
  try {
    const r = await api.post(
      `/api/loads/${encodeURIComponent(props.loadId)}/invoice-preview`,
      buildOverrideBody({ forPreview: true }),
      { timeout: PREVIEW_TIMEOUT_MS, signal: ctrl.signal },
    )
    if (seq !== previewSeq) return
    previewError.value = ''
    previewSubject.value = str(r.subject)
    adoptEmailMessage(r)
    adoptLines(r)
    previewWarnings.value = Array.isArray(r.warnings) ? r.warnings.filter(Boolean).map(str) : []
    // Adopt the peeked number only if we never had one (an older cached dryRun).
    // Refreshing it per render would make the divergence badge flicker.
    if (!peekedInvoiceId.value && r.peekedInvoiceId) peekedInvoiceId.value = str(r.peekedInvoiceId)
    setInvoicePdf(r.invoicePdfBase64)
  } catch (e) {
    if (seq !== previewSeq) return
    // useApi maps a caller abort to code 'ABORT', distinct from its own 'TIMEOUT'.
    // We aborted this one on purpose; a newer render is already running.
    if (e && e.code === 'ABORT') return
    if (linesState.value && e && LINES_REFUSALS.has(e.code)) {
      linesError.value = { code: e.code, message: e.message }
      linesSummary.value = null
    }
    previewError.value = (e && e.message) || 'Could not render the preview.'
  } finally {
    // Only the newest request owns the flag — an older one settling later must
    // not clear the spinner for the render still running.
    if (previewAbort === ctrl) { previewAbort = null; previewing.value = false }
  }
}

// A render's cover note and signature. The note is built from the invoice
// fields, so one from an older render is a note that will not be the one sent:
// while the box still reads exactly the message generated last, it takes the new
// one. Once the dispatcher's text differs it is theirs, and no render touches it —
// but the baseline moves regardless, so "edited" keeps meaning "differs from what
// the server would write now". A response without a message changes nothing.
function adoptEmailMessage(r) {
  if (typeof r.emailSignatureHtml === 'string' && r.emailSignatureHtml) emailSignatureHtml.value = r.emailSignatureHtml
  if (typeof r.emailBodyDefault !== 'string' || !r.emailBodyDefault.trim()) return
  const next = emailBodyText(r.emailBodyDefault)
  if (!edited.value.emailBody) form.emailBody = next
  seeded.value = { ...seeded.value, emailBody: next }
}

// "Use the new message": the current generated message replaces the typed one.
// Only the message changes; every field on the right stays as it is. The button
// leaves with its hint, so the cursor goes to the box instead of being lost.
function useGeneratedMessage() {
  form.emailBody = str(seeded.value.emailBody)
  nextTick(() => { if (emailBodyInput.value) emailBodyInput.value.focus() })
}

// "Keep my message": the dispatcher has seen the new generated message and keeps
// their own. The text and its "edited" badge stay; only the baseline moves to the
// current message, which clears the hint and unblocks Approve — until a field
// change regenerates the message again.
function keepMyMessage() {
  emailBodyEditBase.value = str(seeded.value.emailBody)
  nextTick(() => { if (emailBodyInput.value) emailBodyInput.value.focus() })
}

function onFieldInput() { schedulePreview() }
// Dates commit in one gesture rather than character by character, so debouncing
// them just adds lag; `blur` covers a keyboard-typed date that never fires change.
function onDateCommit() { schedulePreview({ immediate: true }) }

function resetToExtracted() {
  seedForm()
  // Notes reset to EMPTY, not to the note carried over from the last approved
  // draft: nothing about a note is extracted, so "the extracted values" have none.
  // Sent as "" on the next render and on approve, which the server reads as cleared.
  form.notes = ''
  // Empty is now the baseline, so the cleared box reads as reset rather than
  // "edited" and the Reset button disables once nothing else differs.
  seeded.value = { ...seeded.value, notes: '' }
  previewError.value = ''
  schedulePreview({ immediate: true })
}

// Flush a render that was held back while a non-preview tab was showing.
watch(previewTabActive, (active) => { if (active && previewPending.value) runPreview() })

// --- Request body -------------------------------------------------------------
// ONE builder for both the preview and the approve, mirroring the server's single
// parseInvoiceOverrides: two copies of "what gets sent" is how the thing you
// previewed stops being the thing you sent.
//
// Omitted vs empty is a real distinction on the server — an absent key means
// "derive it", "" means "the dispatcher cleared it". If the dryRun never carried
// a key, this modal has nothing to show for it, so its blank input is OUR
// ignorance and not the dispatcher's decision: omit it and let the server derive,
// unless the dispatcher actually typed something.
function has(key) { return Object.prototype.hasOwnProperty.call(pv.value, key) }
function buildOverrideBody({ forPreview = false } = {}) {
  const body = {
    // Always sent: each is required, validated above, and visible on the form.
    invoiceId: form.invoiceId.trim(),
    invoiceDate: form.invoiceDate,        // YYYY-MM-DD, exactly as the input emits it
    orderNumber: form.orderNumber.trim(),
    total: form.total.trim(),             // raw; the server owns money parsing
    // Pinned for the same reason it always was: approve re-runs the whole
    // extraction, so sending the reviewed address is what stops a nondeterministic
    // re-resolve redirecting the draft somewhere the dispatcher never saw.
    recipientEmail: recipient.value.trim(),
    // ⚠️ ALWAYS sent, even empty — the one optional field with no omit arm. On
    // approve an ABSENT key means "reuse the last approved note", so leaving it
    // out after the dispatcher cleared the box would print the old note on an
    // invoice whose preview showed none. Raw: the server trims, turns CRLF into
    // LF and strips control characters itself.
    notes: form.notes,
  }
  if (has('billToName') || edited.value.billToName) body.billToName = form.billToName.trim()
  if (has('brokerName') || edited.value.brokerName) body.brokerName = form.brokerName.trim()
  // ⚠️ The APPROVE has no `has('poNumber')` arm. The dryRun echoes poNumber, so
  // has() is ALWAYS true — which sent the key on every approve and made the
  // server's omitted-vs-empty rule meaningless: `ov.has.poNumber` was permanently
  // set, so needsPoNumber could never fire and the `|| noPoOnRatecon` clause was
  // dead code contradicting its own comment. The approve sends it only when a
  // human has actually answered: typed a value, or ticked "this rate-con has no
  // PO #". Left out, the approve derives the PO # again itself.
  //
  // A PREVIEW sends whatever the form holds. It reads no sheet, so a PO # it is
  // not given renders as none: gone from the PDF's PO line, and from a Bison
  // cover note's "& PO #" — which an untouched message box then adopted, so an
  // edit made after that sent the draft without its PO #.
  if (edited.value.poNumber || noPoOnRatecon.value || (forPreview && has('poNumber'))) body.poNumber = form.poNumber.trim()
  if (has('deliveryDateIso') || edited.value.deliveryDate) body.deliveryDate = form.deliveryDate
  // A non-UI pinned field: moveNumber has no input but IS printed in the
  // Bison cover letter, so passing it through is what keeps the emailed body the
  // one that was reviewed. Same reasoning as the recipient.
  if (has('moveNumber')) body.moveNumber = str(pv.value.moveNumber)
  // The typed email message: approve only, and only when it differs from the
  // generated one. An absent key lets the server write its own, so an unedited
  // draft is byte-identical to the one this route always made. Previews never
  // carry it: the tab shows the typed text itself, so it cannot cost a render.
  // Raw, like notes; the server normalizes it.
  if (!forPreview && edited.value.emailBody) body.emailBody = form.emailBody

  // ⚠️ PREVIEW ONLY — and the asymmetry between the two bodies is the point, not
  // an oversight, so it is the one thing this shared builder branches on.
  //
  // APPROVE derives isBison from the SHEET's broker email. That choice selects the
  // AP inbox, i.e. it decides where money gets invoiced, so it must not be
  // answerable by the client; the server refuses to read it from the body there,
  // and sending it anyway would imply otherwise to the next reader.
  //
  // PREVIEW reads no sheet at all. Left to itself it would infer Bison-ness from
  // the RECIPIENT — which this modal just made editable. Re-route a Bison load to
  // another address and you would preview the generic cover letter but send the
  // Bison one (and the reverse), which is exactly the "what I reviewed is not what
  // was sent" failure the Email tab exists to prevent. So pin the value the dryRun
  // already derived from the sheet.
  //
  // Strict boolean: the server ignores anything that is not true/false and falls
  // back to deriving, so a "false" STRING would silently flip it back on.
  if (forPreview && typeof pinnedIsBison.value === 'boolean') body.isBison = pinnedIsBison.value

  // Advance lines (B20): only when the dryRun carried them. The ticked lines are
  // ALWAYS named on both bodies, [] included: an absent key means "every active
  // line" to the server, which a line saved after the preview would join. The
  // footnote goes only once edited, so an untouched one is the server's default
  // for the lines it prints. Never an amount: the server prints its own. A
  // preview leaves a blank recipient out (previewFormValid lets it run before one
  // is typed; the server refuses an empty address but renders without one).
  if (pv.value.invoiceLines) {
    body.lineIds = form.lineIds.slice()
    if (edited.value.footnote) body.footnote = form.footnote
    if (forPreview && !body.recipientEmail) delete body.recipientEmail
  }
  return body
}

// Approve state — declared BEFORE the immediate watch below (which reads
// approveError) so its `immediate` run during setup doesn't hit a temporal-
// dead-zone ("Cannot access 'approveError' before initialization").
const approving = ref(false)
const approveError = ref('')

// The Order # could not be read off the rate-con, so the server would fall back
// to OUR load id — a number Bison AP cannot match a payment to. It refuses the
// approve with 422 INVOICE_REFS_REQUIRED; this mirrors that refusal so the block
// shows up beside the fields instead of arriving as an error after the click.
//
// A typed value satisfies it. An explicitly EMPTIED PO # also satisfies it —
// clearing a field is a decision, leaving it untouched is not. That is the same
// omitted-vs-empty rule the server's override parser applies, so the two agree.
const noPoOnRatecon = ref(false)
const refsBlocked = computed(() => {
  const p = pv.value
  if (p.needsOrderNumber && !String(form.orderNumber || '').trim()) return true
  // ⚠️ THE CHECKBOX IS NOT CEREMONY — without it this is a dead end. Some
  // rate-cons genuinely carry no PO, and "you may proceed once you type a PO"
  // would leave those loads permanently un-invoiceable. Ticking it sends an
  // explicit empty poNumber, which is what the server's omitted-vs-empty rule
  // accepts: a human said "there isn't one", rather than nobody having looked.
  if (p.needsPoNumber && !String(form.poNumber || '').trim() && !noPoOnRatecon.value) return true
  return false
})
// ⚠️ STOPS BEING TRUE THE MOMENT IT IS FIXED. `pv` is the ORIGINAL dryRun
// response and never changes while the modal is open, so keying the banner on it
// alone would keep insisting the field shows our load number after the
// dispatcher has replaced it with the broker's — telling them a falsehood about
// what they are looking at, which is how a warning stops being believed.
const rateconInferred = computed(() => pv.value.rateconSource === 'drive-content')
const orderNumberIsFallback = computed(
  () => pv.value.orderNumberSource === 'load-id-fallback' && !edited.value.orderNumber,
)

// Never approve a value nobody has seen rendered. A FAILED preview is deliberately
// not a block, though: a render outage would otherwise make the whole feature
// unusable, and the failure is surfaced loudly beside the fields instead. Nor an
// edited email message whose generated original has changed since: it may quote
// an Order # or PO # the invoice no longer carries, so the dispatcher chooses first.
const canApprove = computed(
  () => formValid.value && !emailBodyError.value && !previewing.value && !previewPending.value && !refsBlocked.value
    && !emailBodyDefaultChanged.value,
)
const EMAIL_BODY_STALE_REASON = 'The generated email message changed after you edited it. Open the Email message tab and choose Use the new message or Keep my message.'
const approveBlockedReason = computed(() => {
  if (approving.value || canApprove.value) return ''
  if (firstFieldError.value) return firstFieldError.value
  // The message box is on a tab, so from any other tab say where to find it.
  if (emailBodyError.value) {
    return activeTab.value === 'email'
      ? emailBodyError.value
      : `${emailBodyError.value} Open the Email message tab to fix it.`
  }
  if (refsBlocked.value) {
    return 'Enter the Order # and PO # from the rate confirmation — they could not be read automatically.'
  }
  if (previewing.value) return 'Rendering your changes — approve once the preview updates.'
  if (previewPending.value) {
    return previewTabActive.value
      ? 'Rendering your changes — approve once the preview updates.'
      : 'Open the Invoice tab to render your edits — the draft is only built from values you have seen.'
  }
  // Last: not a fault to fix but a choice to make, so every real reason outranks it.
  if (emailBodyDefaultChanged.value) return EMAIL_BODY_STALE_REASON
  return ''
})
// The footer gives that last reason its own test id.
const approveHeldForMessage = computed(() => approveBlockedReason.value === EMAIL_BODY_STALE_REASON)

// Seed on the CLOSED -> OPEN transition only. The old watcher also fired on any
// new `props.preview` identity: nothing re-fetches while the modal is open today,
// but the moment something does, that shape silently wipes the dispatcher's edits.
watch(
  () => props.open,
  (isOpen, wasOpen) => {
    if (isOpen && !wasOpen && props.preview) {
      buildBlobs()
      seedForm()
      activeTab.value = 'invoice'
      approveError.value = ''
      previewError.value = ''
      previewWarnings.value = []
      // Per-load acknowledgement — it must never carry from one load to the next,
      // or the second load inherits "there is no PO" without anyone saying so.
      noPoOnRatecon.value = false
      // The dryRun response IS a render of the extracted values, so its subject,
      // cover note (seedForm) and signature are correct until the first edit —
      // seed from them rather than blanking and firing a render nobody asked for.
      previewSubject.value = str(pv.value.subject)
      emailSignatureHtml.value = str(pv.value.emailSignatureHtml)
      emailBodyRefusal.value = null
      // The advance lines exactly as the dryRun answered (nothing when it had none).
      const ls = linesState.value
      linesAvailable.value = ls && Array.isArray(ls.available) ? ls.available.slice() : []
      linesSummary.value = ls && ls.summary ? ls.summary : null
      linesError.value = ls && ls.error ? ls.error : null
      linesReceiptWarnings.value = ls && Array.isArray(ls.receiptWarnings) ? ls.receiptWarnings.slice() : []
    } else if (!isOpen) {
      revokeBlobs()
    }
  },
  { immediate: true },
)

onBeforeUnmount(revokeBlobs)

// --- Approve ----------------------------------------------------------------
function onOpenChange(value) {
  if (value) return
  if (approving.value) return // don't orphan an in-flight draft create
  emit('update:open', false)
}

const DUPLICATE_APPROVE_MSG =
  'A draft already exists for this load. Approving creates ANOTHER Gmail draft with a new invoice number (the old draft is NOT removed). Continue?'

// Owner decision #2, surfaced at the moment of commitment: a corrected total is
// INVOICE-ONLY. It names the divergence and states that the sheet does not move —
// and it deliberately never quotes a figure this component was not given. When no
// total could be derived there IS no original, so saying "the sheet says $X" would
// be an invention on the one screen where a number is read as fact.
function totalChangeConfirm() {
  const billed = fmtMoney(moneyValue(form.total))
  // A held C.H. Robinson original rate has no seed, but the server named both figures.
  const chr = pv.value.chrOriginalRate
  if (totalConfirmNeeded.value && chr && chr.originalTotal && chr.rateconTotal) {
    return `This invoice will bill ${billed}.\n\n`
      + `Job Tracking's Payment (the original rate) is ${chr.originalTotal}; the revised rate con shows ${chr.rateconTotal}. `
      + "Job Tracking's Payment column will NOT be changed — revenue, driver pay, investor payouts and the P&L "
      + 'all keep reading the sheet.\n\nContinue?'
  }
  const orig = seededTotalAmount.value != null && seededTotalAmount.value > 0
    ? fmtMoney(seededTotalAmount.value)
    : ''
  if (!orig) {
    return `This invoice will bill ${billed}.\n\n`
      + 'No total could be derived for this load, so that figure comes from you. '
      + "Job Tracking's Payment column will NOT be changed by it — revenue, driver pay, "
      + 'investor payouts and the P&L all keep reading the sheet.\n\nContinue?'
  }
  const src = TOTAL_SOURCE_LABEL[pv.value.totalSource]
  return `This invoice will bill ${billed}.\n\n`
    + `The figure on this load${src ? ` (${src})` : ''} is ${orig}, and it will NOT be changed. `
    + "Job Tracking's Payment column, revenue, driver pay, investor payouts and the P&L "
    + `all keep reading ${orig}.\n\nContinue?`
}

async function approve() {
  if (approving.value || !canApprove.value) return
  // The page's check first, when it gives one. Approve stays held while it reads,
  // so a second click makes nothing.
  let check = null
  if (props.beforeApprove) {
    approving.value = true
    try {
      check = await props.beforeApprove()
    } catch {
      approveError.value = "Could not check this load's drafts. Nothing was sent — try again."
    } finally {
      approving.value = false
    }
    if (!check || !check.go) return
  }
  // Re-approving an already-drafted load mints a SECOND draft + invoice number
  // (the first is not removed), so require an explicit confirm first.
  if (props.alreadyDrafted && !(check && check.asked) && !window.confirm(DUPLICATE_APPROVE_MSG)) return
  // Second confirm, and only for the total: it is the one edit that makes the
  // invoice disagree with the books on purpose.
  if (edited.value.total && !window.confirm(totalChangeConfirm())) return
  approving.value = true
  approveError.value = ''
  try {
    // The SAME body the preview rendered — one builder, so what was reviewed is
    // what is sent. The recipient is pinned for the reason it always was: approve
    // re-runs the whole extraction pipeline (fresh Gemini), so sending the exact
    // address the dispatcher reviewed stops a nondeterministic re-resolve
    // redirecting the draft. The backend still classifies it "manual" only when it
    // differs from its own re-resolved value, so an unchanged send preserves the
    // ratecon/default source badge.
    const body = buildOverrideBody()
    const url = `/api/loads/${encodeURIComponent(props.loadId)}/draft-invoice`
    let r
    try {
      r = await api.post(url, body, { timeout: APPROVE_TIMEOUT_MS })
    } catch (e) {
      // The automatic job already sent this load's invoice (or may have): another
      // goes only with a typed reason, which the server records. Asked once.
      const again = isReissueRefusal(e) ? reissueBody(body, window.prompt(reissuePrompt(e))) : null
      if (!again) throw e
      r = await api.post(url, again, { timeout: APPROVE_TIMEOUT_MS })
    }
    // ⚠️ A 200 is not proof a draft exists. A server with no mail target answers
    // 200 with `preview: true` and creates nothing, so pass that on (strictly —
    // only a real `true`) with its note, and the draft's warnings, which were
    // dropped here before. The parent decides what to say.
    emit('approved', {
      invoiceId: r.invoiceId,
      recipient: recipient.value.trim() || originalTo.value,
      preview: r.preview === true,
      note: str(r.note),
      warnings: Array.isArray(r.warnings) ? r.warnings.filter(Boolean).map(str) : [],
    })
    emit('update:open', false)
  } catch (e) {
    // The server's verdict on the typed message belongs under the message box,
    // like the editor's own: bring its tab up and put the cursor there. The rest
    // of the form is untouched. Only a message that was sent can be refused; any
    // other answer with these codes falls through to the general error below.
    if (e && e.status === 400 && EMAIL_BODY_REFUSALS.has(e.code) && edited.value.emailBody) {
      emailBodyRefusal.value = { text: form.emailBody, message: e.message }
      activeTab.value = 'email'
      // After the render that re-enables the box (approving clears in finally).
      nextTick(() => { if (emailBodyInput.value) emailBodyInput.value.focus() })
      return
    }
    // Gmail (or the fallback) never answered: the draft may exist, so this one
    // says so and never "Nothing was sent". Use "Check Gmail" on the load.
    if (isMaybeSaved(e)) {
      approveError.value = (e && e.message) || "The draft may have been saved in Gmail. Use 'Check Gmail' on the load before drafting again."
      return
    }
    // Always true and worth saying: the modal stays open and every field keeps its
    // value, so a trailer 409 or a validation refusal is a correction, not a redo.
    const msg = (e && e.message) || 'Failed to create the draft.'
    approveError.value = `${msg} Nothing was sent — your edits are still here.`
  } finally {
    approving.value = false
  }
}
</script>

<style scoped>
.idp-header {
  padding: 1rem 2.5rem 1rem 1.5rem;
  border-bottom: 1px solid #e8edf2;
  background: linear-gradient(to bottom, rgba(249, 250, 251, 0.8), #fff);
}

.idp-body {
  display: grid;
  grid-template-columns: 1fr 380px;
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
}

/* Left PDF column: tabs on top, a relatively-positioned stage the absolutely
   positioned PdfZoomViewer fills (inset:0). */
.idp-pdf {
  position: relative;
  display: flex;
  flex-direction: column;
  min-height: 0;
  background: #f1f5f9;
  border-right: 1px solid #e8edf2;
  overflow: hidden;
}
.idp-tabs {
  display: flex;
  gap: 0.35rem;
  padding: 0.6rem 0.75rem;
  background: #fff;
  border-bottom: 1px solid #e8edf2;
  flex-shrink: 0;
}
.idp-tab {
  padding: 0.4rem 0.9rem;
  font-family: inherit;
  font-size: 0.78rem;
  font-weight: 600;
  color: #475569;
  background: #f1f5f9;
  border: 1px solid #e2e8f0;
  border-radius: 999px;
  cursor: pointer;
  transition: all 0.15s;
}
.idp-tab:hover { background: #e2e8f0; }
/* Two classes, the same weight as .idp-tab:hover, and later: the active tab keeps
   its colours under the pointer instead of turning white-on-light. */
.idp-tab.idp-tab-active {
  color: #fff;
  background: #0f2847;
  border-color: #0f2847;
}
.idp-stage {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
}
/* Floating filename caption over the PDF (shown when a load has multiple rate-cons). */
.idp-ratecon-label {
  position: absolute;
  top: 0.5rem;
  left: 50%;
  transform: translateX(-50%);
  z-index: 5;
  max-width: 80%;
  padding: 0.3rem 0.8rem;
  background: rgba(15, 40, 71, 0.92);
  color: #fff;
  font-size: 0.72rem;
  font-weight: 600;
  border-radius: 999px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  pointer-events: none;
}
.idp-pod-fallback {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 0.9rem;
  padding: 1.5rem;
  text-align: center;
  color: #64748b;
  font-size: 0.85rem;
}
.idp-open-link {
  padding: 0.5rem 1rem;
  border-radius: 8px;
  background: #2563eb;
  color: #fff;
  font-size: 0.82rem;
  font-weight: 600;
  text-decoration: none;
}
.idp-open-link:hover { background: #1d4ed8; }

/* Email-message tab: the To/Subject header, then the email itself. */
.idp-email {
  position: absolute;
  inset: 0;
  overflow-y: auto;
  padding: 1rem 1.25rem 1.5rem;
  background: #f8fafc;
}
.idp-email-head {
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
  max-width: 720px;
  margin: 0 auto 1rem;
  padding: 0.7rem 0.9rem;
  background: #fff;
  border: 1px solid #e8edf2;
  border-radius: 10px;
  font-size: 0.85rem;
  color: #1a1d27;
  word-break: break-word;
}
.idp-email-k {
  font-size: 0.62rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: #94a3b8;
  margin-right: 0.5rem;
}
.idp-email-card {
  max-width: 720px;
  margin: 0 auto;
  padding: 1.25rem 1.5rem 1.5rem;
  background: #fff;
  border: 1px solid #e8edf2;
  border-radius: 10px;
}
/* The message box grows with its text instead of scrolling inside itself: an
   invisible copy of the text shares its grid cell and sets the height. The copy
   must wrap exactly as the textarea does (same font, padding and border), or the
   last line of the message hides. minmax(0, 1fr) stops one long unbroken word in
   the copy from widening the column past the card. */
.idp-email-grow {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
}
.idp-email-grow::after {
  content: attr(data-text) ' ';
  visibility: hidden;
  white-space: pre-wrap;
  overflow-wrap: break-word;
  border: 1px solid transparent;
}
/* The draft's own type (buildInvoiceEmailHtml: Arial 14px, black), so the box
   reads as the email rather than as a form field. Two classes, so it outranks
   .idp-input's font and padding; .idp-input:disabled still greys it while the
   draft is being created. */
.idp-email-grow > .idp-email-text,
.idp-email-grow::after {
  grid-area: 1 / 1 / 2 / 2;
  min-height: 8rem;
  padding: 0.75rem 0.9rem;
  font-family: Arial, Helvetica, sans-serif;
  font-size: 14px;
  line-height: 1.5;
  color: #000;
}
.idp-email-text { resize: none; overflow: hidden; }
/* The signature as a mail client shows it: the app's CSS reset strips the <p>
   spacing and the link styling the draft has. */
.idp-email-signature {
  margin-top: 1.25rem;
  font-family: Arial, Helvetica, sans-serif;
  font-size: 14px;
  color: #000;
}
.idp-email-signature :deep(p) { margin: 0 0 1em; }
.idp-email-signature :deep(a) { color: #1155cc; text-decoration: underline; }
/* v-html content is unscoped — keep the logo in bounds. */
.idp-email-signature :deep(img) { max-width: 100%; height: auto; }

/* Right details column. */
.idp-meta {
  padding: 1.25rem 1.5rem;
  overflow-y: auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 1.25rem;
}
.idp-field { display: flex; flex-direction: column; gap: 0.35rem; }
.idp-label {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  flex-wrap: wrap;
  font-size: 0.72rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: #64748b;
}
.idp-badge {
  padding: 1px 7px;
  font-size: 0.62rem;
  font-weight: 700;
  text-transform: none;
  letter-spacing: 0;
  border-radius: 999px;
  border: 1px solid transparent;
  white-space: nowrap;
}
.idp-badge-green { background: #f0fdf4; border-color: #bbf7d0; color: #166534; }
.idp-badge-amber { background: #fffbeb; border-color: #fde68a; color: #92400e; }
.idp-badge-blue { background: #eff6ff; border-color: #bfdbfe; color: #1d4ed8; }

.idp-input {
  width: 100%;
  padding: 0.55rem 0.7rem;
  font-family: inherit;
  font-size: 0.9rem;
  color: #1a1d27;
  background: #fff;
  border: 1px solid #d1d5db;
  border-radius: 8px;
}
.idp-input:focus { outline: none; border-color: #38bdf8; box-shadow: 0 0 0 3px rgba(56, 189, 248, 0.12); }
/* [readonly] shares the disabled treatment: the Subject field is server-owned, and
   it should read as "not yours to change" exactly like a disabled input does. */
.idp-input:disabled,
.idp-input[readonly] { background: #f9fafb; color: #6b7085; }
/* ORDER IS LOAD-BEARING: .is-edited and .is-invalid have equal specificity, so the
   later rule wins. Invalid must outrank edited — a field that is both is a field
   you have to fix. */
.idp-input.is-edited { border-color: #93c5fd; background: #f8fbff; }
.idp-input.is-invalid { border-color: #dc2626; background: #fffafa; }
.idp-hint { font-size: 0.72rem; color: #64748b; margin: 0; }
.idp-hint-warn { color: #b45309; }
/* The Notes box: the .idp-input frame, taller, and resizable downwards only so
   the 380px column never scrolls sideways. */
.idp-textarea {
  display: block;
  min-height: 5.5rem;
  line-height: 1.4;
  resize: vertical;
}
/* An aside inside the uppercase label ("optional"): reads as a hint, not a title. */
.idp-label-aside {
  font-weight: 500;
  text-transform: none;
  letter-spacing: 0;
  color: #94a3b8;
}
/* Error on the left, the counter pinned right whether or not there is an error —
   under Notes and under the email message. */
.idp-notes-foot { display: flex; align-items: baseline; gap: 0.75rem; }
.idp-count { margin-left: auto; white-space: nowrap; font-variant-numeric: tabular-nums; }
/* After .idp-hint on purpose: equal specificity, so the later rule wins. */
.idp-count-near { color: #b45309; font-weight: 600; }
/* The "no PO #" acknowledgement. Sits with the hints because that is what it
   is — a line of guidance the dispatcher answers, not a settings toggle. */
.idp-check { display: flex; align-items: center; gap: 0.4rem; margin-top: 0.25rem; cursor: pointer; }
.idp-check input { cursor: pointer; }
.idp-check input:disabled { cursor: default; }

/* Two-up pairs — [Invoice # | Invoice date] and [Order # | PO #]. They are read
   together, so they sit together. min-width:0 stops a date input's intrinsic
   minimum width from overflowing the 380px column. */
.idp-row2 {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 0.75rem;
}
.idp-row2 > * { min-width: 0; }

.idp-reset-row { display: flex; justify-content: flex-end; }

/* A badge that is also a control ("use broker name"). Element-qualified, so every
   plain <span> badge is untouched. */
button.idp-badge { font-family: inherit; cursor: pointer; }
button.idp-badge:hover:not(:disabled) { filter: brightness(0.96); }
button.idp-badge:disabled { opacity: 0.6; cursor: not-allowed; }

.idp-mono { font-family: 'JetBrains Mono', ui-monospace, monospace; font-size: 0.82rem; }

.idp-error {
  padding: 0.6rem 0.8rem;
  border-radius: 8px;
  font-size: 0.8rem;
  line-height: 1.45;
  background: #fef2f2;
  border: 1px solid #fecaca;
  color: #b91c1c;
}

/* Amber, not red — a missing rate-con is a "check this before you approve",
   not a failure; the draft is still valid without one. */
.idp-warn {
  padding: 0.6rem 0.8rem;
  border-radius: 8px;
  font-size: 0.8rem;
  line-height: 1.45;
  background: #fffbeb;
  border: 1px solid #fde68a;
  color: #92400e;
}

.idp-warn strong {
  display: block;
  font-weight: 600;
  margin-bottom: 0.15rem;
}

/* Neutral, not amber: a restricted rate-con is attached as usual; this only
   says why its tab is missing. */
.idp-info {
  padding: 0.6rem 0.8rem;
  border-radius: 8px;
  font-size: 0.8rem;
  line-height: 1.45;
  background: #f8fafc;
  border: 1px solid #e2e8f0;
  color: #334155;
}

.idp-info strong {
  display: block;
  font-weight: 600;
  margin-bottom: 0.15rem;
}

.idp-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  flex-wrap: wrap;
  padding: 0.85rem 1.5rem;
  border-top: 1px solid #e8edf2;
  background: #fafafa;
  flex-shrink: 0;
}
.idp-foot-note { font-size: 0.75rem; color: #64748b; }
/* A blocked-approve reason or the stale-message note is a warning. The grey above
   is declared after .idp-hint-warn with the same weight, so it needs two classes. */
.idp-foot-note.idp-hint-warn { color: #b45309; }
.idp-foot-actions { display: flex; gap: 0.5rem; margin-left: auto; }
.idp-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.45rem;
  padding: 0.55rem 1.1rem;
  font-family: inherit;
  font-size: 0.85rem;
  font-weight: 600;
  border-radius: 8px;
  cursor: pointer;
}
.idp-btn:disabled { opacity: 0.6; cursor: not-allowed; }
.idp-btn-ghost { border: 1px solid #d1d5db; background: #fff; color: #374151; }
.idp-btn-ghost:hover:not(:disabled) { background: #f9fafb; }
.idp-btn-primary { border: 1px solid #0f2847; background: #0f2847; color: #fff; }
.idp-btn-primary:hover:not(:disabled) { background: #17385f; }
.idp-spinner {
  width: 14px;
  height: 14px;
  border: 2px solid rgba(255, 255, 255, 0.45);
  border-top-color: #fff;
  border-radius: 50%;
  animation: idp-spin 0.7s linear infinite;
}
@keyframes idp-spin { to { transform: rotate(360deg); } }

/* Mobile: stack the PDF over the details; let the body scroll as a column. */
@media (max-width: 900px) {
  .idp-body {
    grid-template-columns: 1fr;
    display: flex;
    flex-direction: column;
    overflow-y: auto;
  }
  .idp-pdf {
    border-right: none;
    border-bottom: 1px solid #e8edf2;
    min-height: 55vh;
  }
  .idp-stage { min-height: 320px; }
  .idp-meta { overflow-y: visible; }
}
@media (max-width: 560px) {
  /* Two inputs side by side stop being readable well before this; a date input in
     particular has a large intrinsic minimum. */
  .idp-row2 { grid-template-columns: 1fr; }
  .idp-foot-actions { width: 100%; }
  .idp-foot-actions .idp-btn { flex: 1; justify-content: center; }
}
</style>
