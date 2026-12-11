<template>
  <div>
    <div class="dash-search-bar" style="display:flex;align-items:center;justify-content:space-between;gap:1rem;flex-wrap:wrap;">
      <div style="display:flex;align-items:center;gap:0.5rem;flex-wrap:wrap;">
        <Input v-model="searchQuery" type="text" :placeholder="isMobile ? SEARCH_PLACEHOLDER_PHONE : SEARCH_PLACEHOLDER" class="max-w-[320px]" />
        <!-- Needs Review and Needs attention: one on at a time, one look. Each
             stays while it is on, even at (0), so it can be turned off; Needs
             attention goes off with its button when its role gate hides it. -->
        <button
          v-if="needsReviewCount > 0 || needsReviewOnly"
          type="button"
          class="quick-toggle"
          :class="{ 'quick-toggle--on': needsReviewOnly }"
          :aria-pressed="needsReviewOnly"
          :title="needsReviewOnly ? 'Showing only loads that need review' : REVIEW_FILTER_TITLE"
          @click="pressQuick('review')"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:0.35rem;"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
          Needs Review ({{ needsReviewCount }})
        </button>
        <!-- Automatic invoice drafts (Super Admin only): a load a person must draft,
             or a draft whose load changed since. auto-toggle is the name the e2e
             scripts find it by; it carries no style. -->
        <button
          v-if="auth.isSuperAdmin && (autoAttentionCount > 0 || autoAttentionOnly)"
          type="button"
          class="quick-toggle auto-toggle"
          :class="{ 'quick-toggle--on': autoAttentionOnly }"
          :aria-pressed="autoAttentionOnly"
          :title="autoAttentionOnly ? 'Showing only loads whose automatic invoice draft needs attention' : 'Show only loads whose automatic invoice draft needs attention'"
          @click="pressQuick('attention')"
        >
          Needs attention ({{ autoAttentionCount }})
        </button>
      </div>
      <PaginationBar :page="page" :page-size="pageSize" :total="filteredJobs.length" :total-pages="totalPages" :sizes="sizes" keep-size-choice @go="goTo" @size="setSize" style="margin:0;padding:0;border:none;" />
    </div>

    <!-- Per-driver history + export — Super Admin only.
         Its own bar rather than more controls in the search row: these answer a
         different question ("what did this driver do, and give me the file")
         than the load-number lookup above, and inlining them made the row wrap
         into a ragged two lines with no clue what the bare dates applied to.
         The driver list is built from the completed loads themselves, never from
         the active-driver roster: work done by a since-deactivated driver is
         exactly the history this answers, and a roster-backed dropdown would
         silently hide it. -->
    <div v-if="auth.isSuperAdmin" class="cl-bar">
      <div v-if="driverCol" class="cl-field">
        <label class="cl-label" for="cl-driver">Driver</label>
        <select id="cl-driver" v-model="driverFilter" class="dash-select cl-control cl-driver">
          <option value="">All drivers</option>
          <option v-for="d in driverOptions" :key="d.key" :value="d.key">{{ d.label }}</option>
        </select>
      </div>

      <!-- Labelled, because two bare mm/dd/yyyy boxes give no clue which date
           they filter on. The basis is the date AS RECORDED on the load — the
           same value the P&L, payouts and invoicing count it on — so a range
           here always agrees with the money. Loads delivered before 2026-08-03
           were stamped in UTC off the VPS, so a late-evening delivery from that
           era is recorded on the following day and filters there too; that is
           the date it was settled on. Loads from 2026-08-03 to 2026-10-08 are
           stamped in Houston time and loads from 2026-10-09 on in the app zone
           (US Eastern), so each is recorded on its business day of the time. -->
      <div class="cl-field">
        <label class="cl-label" for="cl-from">Delivered <span class="cl-tz">(as recorded)</span></label>
        <div class="cl-dates">
          <input id="cl-from" v-model="fromDate" type="date" class="cl-control cl-date" :max="toDate || undefined" aria-label="Delivered on or after (date as recorded on the load)" />
          <span class="cl-dash" aria-hidden="true">–</span>
          <input v-model="toDate" type="date" class="cl-control cl-date" :min="fromDate || undefined" aria-label="Delivered on or before (date as recorded on the load)" />
        </div>
      </div>

      <button v-if="filtersActive" type="button" class="cl-clear" title="Clear the driver and date filters" @click="clearFilters">Clear</button>

      <!-- Shown while automatic drafts are on or shadowing: which broker domains a
           draft may go to, and which brokers are left out. -->
      <button v-if="auth.isSuperAdmin && autoMode !== 'off'" type="button" class="cl-clear cl-auto" title="Choose the broker domains automatic invoice drafts may go to, and the brokers they leave out" @click="openAutoSettings">Automatic drafts…</button>

      <!-- Pushed right: this is the action, not another filter. -->
      <div class="cl-actions">
        <span v-if="filtersActive" class="cl-count">{{ filteredJobs.length }} load{{ filteredJobs.length === 1 ? '' : 's' }}</span>
        <button type="button" class="cl-download" :disabled="!canDownload" :title="downloadTitle" @click="downloadExport">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
          Download CSV
        </button>
      </div>
      <!-- The export endpoint only understands driver + date range, so a live
           load-number search or the Needs Review toggle would make the file
           wider than the table. Say so rather than surprise them. -->
      <p v-if="exportWiderThanTable" class="cl-note">{{ auth.isSuperAdmin && autoMode !== 'off' ? 'Search, Needs Review and Needs attention aren’t applied to the downloaded file.' : 'Search and Needs Review aren’t applied to the downloaded file.' }}</p>
    </div>
    <div class="overflow-x-auto">
      <Table v-if="filteredJobs.length > 0">
        <TableHeader>
          <TableRow>
            <TableHead v-for="col in displayCols" :key="col">{{ col }}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow v-for="job in paginatedItems" :key="job._rowIndex" class="cursor-pointer" @click="openDetail(job)">
            <TableCell v-for="col in displayCols" :key="col">
              <StatusBadge v-if="/status/i.test(col) && job[col]" :status="job[col]" />
              <div v-else-if="col === 'Pickup' || col === 'Drop-off'" class="addr-cell">
                <span class="addr-street">{{ addrStreet(job, col) || addrCsz(job, col) || '—' }}</span>
                <span v-if="addrStreet(job, col) && addrCsz(job, col)" class="addr-csz">{{ addrCsz(job, col) }}</span>
              </div>
              <template v-else-if="col === loadIdCol">
                <span v-if="needsReview(job)" :style="reviewBadgeStyle" :title="reviewReasonText(job)">⚠ {{ reviewBadgeText(job) }}</span>
                {{ cellValue(job, col) || loadIdShown(job, col) }}
                <span v-if="refVia(job)" class="ref-chip">{{ refChipText(refVia(job)) }}</span>
                <span v-if="auth.isSuperAdmin && autoChip(job)" class="auto-chip" :class="`auto-chip--${autoChip(job).tone}`" :title="autoChip(job).reason">{{ autoChip(job).label }}</span>
              </template>
              <template v-else>{{ cellValue(job, col) }}</template>
            </TableCell>
          </TableRow>
        </TableBody>
      </Table>
      <EmptyState v-else>{{ emptyMessage }}</EmptyState>
    </div>
    <Dialog :open="!!selectedJob" @update:open="v => { if (!v) selectedJob = null }">
      <DialogContent class="max-w-[700px] max-h-[88vh] flex flex-col overflow-hidden" style="padding:0;">
        <DialogHeader class="border-b border-gray-100 bg-muted/50" style="padding:1.25rem 1.5rem;">
          <div style="display:flex;align-items:center;gap:0.5rem;flex-wrap:wrap;">
            <DialogTitle>{{ loadIdShownValue || 'Load Details' }}</DialogTitle>
            <span v-if="selectedJob && needsReview(selectedJob)" :style="reviewBadgeStyle" :title="reviewReasonText(selectedJob)">⚠ {{ reviewBadgeText(selectedJob) }}</span>
            <!-- Invoice drafting is Super Admin only (owner, 2026-09-26): every
                 draft route answers anyone else 403. -->
            <button v-if="auth.isSuperAdmin" type="button" :disabled="drafting" :style="draftBtnStyle" @click="draftInvoice" title="Preview the invoice, POD, and rate-con and verify the recipient, then approve to save a Gmail draft for you to send.">{{ drafting ? 'Preparing…' : '✉ Draft Invoice Email' }}</button>
            <!-- Process with Triumph: one press, no question; the server says when it shows. -->
            <button v-if="auth.isSuperAdmin && (showProcessButton || triumphPressing)" type="button" class="triumph-btn" :disabled="triumphPressing" title="Hands this load's invoice, the one already sent to the broker, to Triumph." @click="processWithTriumph">{{ triumphPressing ? 'Sending to Triumph…' : 'Process with Triumph' }}</button>
          </div>
          <template v-if="auth.isSuperAdmin">
            <div v-if="draftResult" class="draft-result" :style="draftMsgStyle" :role="draftResult.tone === 'error' ? 'alert' : 'status'">
              {{ draftResult.msg }}
              <span v-for="w in draftResult.warnings || []" :key="w" style="display:block;margin-top:0.2rem;font-weight:500;">⚠ {{ w }}</span>
            </div>
            <div v-if="approvedDraft" :style="approvedLineStyle">
              <span>✓ Draft #{{ approvedDraft.invoice_id }} → {{ approvedDraft.recipient }} · {{ fmtDraftDate(approvedDraft.created_at) }}</span>
              <button type="button" :style="reviewLinkStyle" :disabled="drafting" @click="draftInvoice">Review</button>
            </div>
            <!-- The automatic draft's status, in lib/autoInvoiceStatus.js's words. -->
            <div v-if="selectedAutoChip" class="auto-line" :class="`auto-line--${selectedAutoChip.tone}`">
              <span class="auto-line-text"><strong>{{ selectedAutoChip.label }}.</strong> {{ selectedAutoChip.reason }}</span>
              <button v-if="canMarkChecked(selectedJob._autoInvoice)" type="button" class="auto-line-btn" :disabled="autoBusy" @click="autoInvoiceAction('checked')">Mark checked</button>
              <button v-if="canTryAgain(selectedJob._autoInvoice)" type="button" class="auto-line-btn" :disabled="autoBusy" @click="autoInvoiceAction('retry')">Try again</button>
            </div>
            <div v-if="autoActionResult" class="auto-result" :class="`auto-result--${autoActionResult.tone}`" :role="autoActionResult.tone === 'error' ? 'alert' : 'status'">{{ autoActionResult.msg }}</div>
            <!-- Process with Triumph: where the load stands, in lib/factoringStatus.js's words. -->
            <div v-if="triumphResult" class="auto-line triumph-line" :class="`auto-line--${triumphResult.tone}`" :role="triumphResult.tone === 'bad' ? 'alert' : 'status'">
              <span class="auto-line-text">{{ triumphResult.text }}</span>
            </div>
            <div v-else-if="selectedTriumphTile" class="auto-line triumph-line" :class="`auto-line--${selectedTriumphTile.tone}`" role="status">
              <span class="auto-line-text">{{ selectedTriumphTile.text }}</span>
              <button v-if="selectedTriumphTile.tryAgain" type="button" class="auto-line-btn" :disabled="triumphRetrying" @click="retryTriumph">{{ triumphRetrying ? 'Trying again…' : 'Try again' }}</button>
            </div>
            <!-- Each step of the load's way to Triumph, from the server's own facts. -->
            <ol v-if="!triumphResult && selectedTriumphSteps.length" class="triumph-steps" aria-label="Where this load stands with Triumph">
              <li v-for="step in selectedTriumphSteps" :key="step.key" class="triumph-step" :class="{ 'triumph-step--done': step.done }">
                <span class="triumph-step-mark" aria-hidden="true">{{ step.done ? '✓' : '○' }}</span>
                <span>{{ step.text }}</span>
              </li>
            </ol>
            <!-- Factored loads (Triumph), in lib/factoringStatus.js's words. -->
            <FactoringControls :job="selectedJob" :load-id="loadRefValue" @changed="onFactoringChanged" />
            <!-- A Draft Invoice press whose Gmail draft may be there: "Check Gmail"
                 searches for it, or (the fallback's drafts) asks a person. -->
            <div v-if="selectedInflight" class="auto-line auto-line--warn">
              <span class="auto-line-text">{{ selectedInflight.text }}</span>
              <button v-if="selectedInflight.canCheck && !(selectedInflight.askPerson || inflightAsk)" type="button" class="auto-line-btn" :disabled="inflightBusy" @click="checkGmail()">Check Gmail</button>
            </div>
            <div v-if="selectedInflight && selectedInflight.canCheck && (selectedInflight.askPerson || inflightAsk)" class="auto-line auto-line--warn">
              <span class="auto-line-text">Look in Gmail Drafts and Sent Mail, then say whether the draft is there.</span>
              <input v-model="inflightReason" class="inflight-reason" type="text" maxlength="200" placeholder="Reason (required)" aria-label="Reason" :disabled="inflightBusy" />
              <button type="button" class="auto-line-btn" :disabled="inflightBusy || !reasonInput(inflightReason)" @click="checkGmail('in_gmail')">It is in Gmail</button>
              <button type="button" class="auto-line-btn" :disabled="inflightBusy || !reasonInput(inflightReason)" @click="checkGmail('not_in_gmail')">It is not in Gmail</button>
            </div>
            <div v-if="inflightResult" class="inflight-result" :class="`inflight-result--${inflightResult.tone}`" :role="inflightResult.tone === 'error' ? 'alert' : 'status'">{{ inflightResult.msg }}</div>
          </template>
          <DialogDescription class="sr-only">Details for load {{ loadIdShownValue }}</DialogDescription>
        </DialogHeader>
        <div style="padding:1.25rem;overflow-y:auto;flex:1;">
          <!-- Why the load is flagged, and where it can be fixed: a completed load
               isn't listed in Active Loads, so the fix is its Job Tracking row in
               Data Manager (Super Admin only; that page refuses a Payment change in
               a closed month). An unconfirmed pickup date has its own block below:
               its closed-month variant can't be fixed anywhere. -->
          <p v-if="reviewNoteText" class="review-note" role="note">
            {{ reviewNoteText }}
            <template v-if="auth.isSuperAdmin">Fix it on the load's Job Tracking row in <RouterLink to="/data" class="review-note-link">Data Manager</RouterLink>. A closed month's Payment can't be changed.</template>
            <template v-else>A Super Admin can fix it in Data Manager. A closed month's Payment can't be changed.</template>
          </p>
          <!-- An unconfirmed rate-con pickup date: why, and in an open month the
               button that keeps the date as it is (the closed-month code has none). -->
          <div v-if="selectedJob && pickupReview(selectedJob)" class="pickup-review" role="note">
            <span>{{ pickupReviewText(selectedJob) }}</span>
            <button v-if="canConfirmPickup && canMarkPickupConfirmed(selectedJob, loadIdCol)" type="button" class="pickup-review-btn" :disabled="pickupMarking" :title="pickupConfirmTitle(selectedJob)" @click="markPickupConfirmed">{{ pickupMarking ? 'Marking…' : pickupConfirmLabel(selectedJob) }}</button>
          </div>
          <p v-if="pickupMarkError" class="pickup-review-error" role="alert">{{ pickupMarkError }}</p>
          <!-- The arrival pickup date's read-only line: the server's facts, worded by lib/pickupArrival.js. -->
          <p v-if="selectedJob && pickupArrivalLine(selectedJob)" class="pickup-arrival" role="note">{{ pickupArrivalLine(selectedJob) }}</p>
          <div v-if="selectedJob && (selectedJob._pickupStreet || selectedJob._pickupLocation || selectedJob._dropStreet || selectedJob._dropLocation)" style="margin-bottom:1rem;">
            <div class="dash-section-title">Pickup &amp; Drop-off</div>
            <div class="dash-detail-grid">
              <div style="display:flex;flex-direction:column;gap:2px;padding:0.75rem;border-bottom:1px solid #f3f4f6;">
                <span style="font-size:0.68rem;font-weight:600;text-transform:uppercase;color:#9ca3af;">Pickup</span>
                <span class="addr-street" style="font-size:0.875rem;">{{ selectedJob._pickupStreet || selectedJob._pickupLocation || '—' }}</span>
                <span v-if="selectedJob._pickupStreet && selectedJob._pickupLocation" class="addr-csz" style="font-size:0.8rem;">{{ selectedJob._pickupLocation }}</span>
              </div>
              <div style="display:flex;flex-direction:column;gap:2px;padding:0.75rem;border-bottom:1px solid #f3f4f6;">
                <span style="font-size:0.68rem;font-weight:600;text-transform:uppercase;color:#9ca3af;">Drop-off</span>
                <span class="addr-street" style="font-size:0.875rem;">{{ selectedJob._dropStreet || selectedJob._dropLocation || '—' }}</span>
                <span v-if="selectedJob._dropStreet && selectedJob._dropLocation" class="addr-csz" style="font-size:0.8rem;">{{ selectedJob._dropLocation }}</span>
              </div>
            </div>
          </div>
          <template v-for="section in detailSections" :key="section.title">
            <div v-if="section.fields.length" style="margin-bottom:1rem;">
              <div class="dash-section-title">{{ section.title }}</div>
              <div class="dash-detail-grid">
                <div v-for="field in section.fields" :key="field.col" :style="[field.wide ? 'grid-column:span 2' : '']" style="display:flex;flex-direction:column;gap:2px;padding:0.75rem;border-bottom:1px solid #f3f4f6;">
                  <span style="font-size:0.68rem;font-weight:600;text-transform:uppercase;color:#9ca3af;">{{ field.col }}</span>
                  <span style="font-size:0.875rem;">{{ field.value || '\u2014' }}</span>
                </div>
              </div>
            </div>
          </template>
          <div style="margin-bottom:1rem;">
            <div class="dash-section-title">Status Timeline</div>
            <div class="dash-detail-grid" style="display:block;padding:0.75rem;">
              <StatusTimeline v-if="loadRefValue" :load-id="loadRefValue" />
            </div>
          </div>
          <div style="margin-bottom:1rem;">
            <div class="dash-section-title">Documents</div>
            <div class="dash-detail-grid" style="display:block;padding:0.75rem;">
              <!-- Persistent, not a toast: the refusal that actually lands here is
                   the 409 "last POD on a delivered load" guard, and its message
                   explains the load would stop being invoiceable. -->
              <div v-if="docError" role="alert" :style="docErrorStyle">{{ docError }}</div>
              <div v-if="loadingDocs" style="text-align:center;color:#6b7280;font-size:0.875rem;padding:0.75rem;">Loading...</div>
              <div v-else-if="loadDocs.length === 0" style="text-align:center;color:#6b7280;font-size:0.875rem;padding:0.75rem;">No documents</div>
              <!-- A load whose ID this user is served withheld: the server lists its
                   documents by type and upload time only (documentsWithheld). -->
              <div v-else-if="docsWithheldNote" style="display:flex;flex-direction:column;gap:0.5rem;">
                <div v-for="doc in loadDocs" :key="doc.id" style="display:flex;align-items:center;gap:0.5rem;padding:0.25rem 0;">
                  <span style="font-size:0.75rem;font-weight:600;padding:2px 8px;border-radius:4px;background:#f0f9ff;color:#0284c7;flex-shrink:0;">{{ doc.type }}</span>
                  <span style="font-size:0.7rem;color:#94a3b8;">Uploaded {{ fmtUploaded(doc.uploaded_at) }}</span>
                </div>
                <span style="font-size:0.75rem;color:#6b7280;">{{ docsWithheldNote }}</span>
              </div>
              <!-- Filename over a muted upload time, matching ActiveLoadsTab and the
                   driver's DocumentList. On a completed load this is the evidence
                   trail for when the POD backing the invoice actually arrived. -->
              <div v-else style="display:flex;flex-direction:column;gap:0.5rem;">
                <div v-for="doc in loadDocs" :key="doc.id" style="display:flex;align-items:center;justify-content:space-between;padding:0.25rem 0;">
                  <div style="display:flex;align-items:center;gap:0.5rem;min-width:0;flex:1;">
                    <span style="font-size:0.75rem;font-weight:600;padding:2px 8px;border-radius:4px;background:#f0f9ff;color:#0284c7;flex-shrink:0;">{{ doc.type }}</span>
                    <div style="display:flex;flex-direction:column;min-width:0;">
                      <!-- Phone-camera uploads produce long underscore-joined names,
                           which don't word-break and would shove View off the row. -->
                      <span :title="doc.file_name" style="font-size:0.875rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">{{ doc.file_name }}</span>
                      <span style="font-size:0.7rem;color:#94a3b8;">Uploaded {{ fmtUploaded(doc.uploaded_at) }}</span>
                    </div>
                  </div>
                  <!-- Actions in one non-shrinking group so a long
                       underscore-joined filename ellipsizes instead of pushing
                       View/X off the row. -->
                  <div style="display:flex;align-items:center;gap:0.35rem;flex-shrink:0;">
                    <a v-if="doc.drive_url" :href="doc.drive_url" target="_blank" style="font-size:0.75rem;color:#38bdf8;">View</a>
                    <button
                      v-if="canManageDocs"
                      type="button"
                      class="doc-del"
                      :disabled="deletingDocId === doc.id"
                      :aria-label="`Delete ${doc.file_name || doc.type || 'document'}`"
                      :title="`Delete ${doc.file_name || doc.type || 'document'}`"
                      @click="confirmDeleteDoc(doc)"
                    >
                      <span v-if="deletingDocId === doc.id" class="doc-del-spin"></span>
                      <svg v-else width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                    </button>
                  </div>
                </div>
              </div>
            </div>
            <!-- Admin upload, mirroring ActiveLoadsTab. A missing POD is usually
                 noticed *after* the load lands here (it's what blocks Draft
                 Invoice Email above), so this is the screen where a Super Admin
                 or Dispatcher needs to attach one on the driver's behalf. -->
            <div v-if="loadRefValue && canManageDocs" style="margin-top:0.75rem;">
              <DocumentUpload
                :load-id="loadRefValue"
                :load-label="loadIdShownValue"
                :driver-name="selectedJobDriverName"
                :row-index="selectedJob?._rowIndex || 0"
                @uploaded="refreshDocs"
              />
            </div>
          </div>
          <div v-if="auth.isSuperAdmin" style="margin-bottom:1rem;">
            <div class="dash-section-title">Driver Rating</div>
            <div class="dash-detail-grid" style="display:block;padding:0.75rem;">
              <div style="display:flex;align-items:center;gap:0.75rem;">
                <StarRating v-model="loadRating" @update:model-value="submitRating" />
                <span v-if="loadRating" style="font-size:0.8rem;color:#6b7280;">{{ loadRating }}/5</span>
                <span v-else style="font-size:0.8rem;color:#9ca3af;">Not rated</span>
              </div>
            </div>
          </div>
          <div>
            <div class="dash-section-title">Route Map</div>
            <!-- A delivered load has no live position: the one map draws the
                 planned pickup → drop-off lane LoadHaulSection reads. -->
            <DriverRouteMap :load="selectedJob" :headers="mapHeaders" :driver-position="null" :planned-lane="plannedLane" dispatch-mode />
            <LoadHaulSection :load-id="loadRefValue" :open="!!selectedJob" @lane="onPlannedLane" />
          </div>
          <RateConStopDetailsSection :load-id="loadRefValue" :open="!!selectedJob" />
          <ChrSendBadge v-if="auth.isSuperAdmin" :load-id="loadIdValue" :open="!!selectedJob" />
          <RateConPdfSection v-if="auth.isSuperAdmin" :load-id="loadIdValue" :open="!!selectedJob" />
        </div>
      </DialogContent>
    </Dialog>
    <!-- "Mark confirmed" asks first only when the pane shows evidence against the
         date: the driver's tap on another day, or a later rate con over a person's date. -->
    <ConfirmModal
      :open="!!pickupPrompt"
      :title="pickupPrompt ? pickupPrompt.title : ''"
      :message="pickupPrompt ? pickupPrompt.message : ''"
      :confirm-text="pickupPrompt ? pickupPrompt.confirmText : 'Confirm'"
      @confirm="answerPickupPrompt(true)"
      @cancel="answerPickupPrompt(false)"
    />
    <InvoiceDraftPreviewModal
      v-if="previewData"
      :open="previewOpen"
      :load-id="loadIdValue"
      :preview="previewData"
      :pod-url="podUrl"
      :already-drafted="!!approvedDraft"
      :before-approve="autoMode === 'on' ? beforeApproveDraft : null"
      @update:open="v => { previewOpen = v }"
      @approved="onDraftApproved"
    />
    <!-- Automatic invoice drafts' settings (Super Admin only). -->
    <Dialog v-if="auth.isSuperAdmin" :open="autoSettingsOpen" @update:open="v => { if (!v) autoSettingsOpen = false }">
      <DialogContent class="max-w-[560px]">
        <DialogHeader>
          <DialogTitle>Automatic invoice drafts</DialogTitle>
          <DialogDescription>{{ autoModeText }}</DialogDescription>
        </DialogHeader>
        <div class="auto-settings">
          <p v-if="autoSettingsProblem" class="auto-settings-problem" role="alert">{{ autoSettingsProblem }}</p>
          <p v-if="recipientCheckView" class="auto-settings-problem" role="alert">{{ recipientCheckView.text }}</p>
          <p v-if="alertsView" class="auto-settings-problem" role="alert">{{ alertsView.text }}</p>
          <template v-if="autoSendView">
            <p class="auto-settings-label">Automatic sending</p>
            <p :class="autoSendView.stopped ? 'auto-settings-problem' : 'auto-settings-help'">{{ autoSendView.text }}</p>
            <button v-if="autoSendView.canStop" type="button" class="cl-clear" :disabled="autoSendStopping" @click="stopAutoSend">{{ autoSendStopping ? 'Stopping…' : 'Stop automatic sending' }}</button>
          </template>
          <label class="auto-settings-label" for="auto-confirmed">Confirmed broker domains</label>
          <p class="auto-settings-help">A broker other than Bison gets an automatic draft only when its Email on Job Tracking is on one of these domains, and only to its rate con's billing email on the same domain. Free mail can't be confirmed. One domain per line, such as example-broker.com.</p>
          <textarea id="auto-confirmed" v-model="autoConfirmedText" rows="4" class="auto-settings-text" spellcheck="false" :disabled="autoSettingsLoading || !autoSettingsRead" />
          <label class="auto-settings-label" for="auto-opt-out">Brokers left out</label>
          <p class="auto-settings-help">Loads for these domains, and their subdomains, are never drafted automatically: invoice them by hand.</p>
          <textarea id="auto-opt-out" v-model="autoOptOutText" rows="3" class="auto-settings-text" spellcheck="false" :disabled="autoSettingsLoading || !autoSettingsRead" />
          <p v-if="autoSettingsError" class="auto-settings-error" role="alert">{{ autoSettingsError }}</p>
          <div class="auto-settings-actions">
            <button type="button" class="cl-clear" @click="autoSettingsOpen = false">Cancel</button>
            <button type="button" class="cl-download" :disabled="!autoSettingsCanSave" @click="saveAutoSettings">{{ autoSettingsSaving ? 'Saving…' : 'Save' }}</button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  </div>
</template>

<script setup>
import { computed, ref, watch, nextTick } from 'vue'
import { useLoadboardPaging } from '../../composables/useLoadboardPaging'
import { useApi } from '../../composables/useApi'
import { useToast } from '../../composables/useToast'
import { useAuthStore } from '../../stores/auth'
import { useDashboardStore } from '../../stores/dashboard'
import { Input } from '@/components/ui/input'
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '@/components/ui/table'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog'
import StatusBadge from '../shared/StatusBadge.vue'
import StatusTimeline from '../shared/StatusTimeline.vue'
import StarRating from '../shared/StarRating.vue'
import EmptyState from '../shared/EmptyState.vue'
import PaginationBar from '../shared/PaginationBar.vue'
import DriverRouteMap from '../driver/DriverRouteMap.vue'
import LoadHaulSection from './LoadHaulSection.vue'
import RateConStopDetailsSection from './RateConStopDetailsSection.vue'
import RateConPdfSection from './RateConPdfSection.vue'
import ChrSendBadge from '../integrations/ChrSendBadge.vue'
import DocumentUpload from '../driver/DocumentUpload.vue'
import InvoiceDraftPreviewModal from './InvoiceDraftPreviewModal.vue'
import FactoringControls from './FactoringControls.vue'
import { inflightLine, reasonInput, canProcess, triumphTile, triumphSteps, pressFailure } from '../../lib/factoringStatus'
import ConfirmModal from '../shared/ConfirmModal.vue'
import { needsReview, countNeedsReview, reviewBadgeText, reviewReasonText, REVIEW_FILTER_TITLE, pickupReview, pickupReviewText, canMarkPickupConfirmed, pickupConfirmTitle, pickupConfirmLabel, runPickupConfirm, pickupConfirmedToast, pickupConfirmErrorText, pickupChanged, withoutPickupReview, freshReview, freshPane } from '../../lib/loadReview'
import { pickupArrivalLine } from '../../lib/pickupArrival'
import { AUTO_INVOICE_REASONS, autoInvoiceRowChip, autoInvoiceNeedsAttention, canMarkChecked, canTryAgain, tryAgainConfirmText, tryAgainDoneText, recheckLoadDrafts, canSaveAutoSettings, autoSendState, AUTO_SEND_STOP_CONFIRM } from '../../lib/autoInvoiceStatus'
import { searchLoads, refChipText, SEARCH_PLACEHOLDER, SEARCH_PLACEHOLDER_PHONE } from '../../lib/loadSearch'
import { pressQuickFilter, completedEmptyText } from '../../lib/completedLoadsFilters'
import { parseJsonCell, detailValue } from '../../lib/loadDetail'
import { useViewport } from '../../composables/useViewport'
import { normDriver } from '../../lib/driverName'
import { loadRef, loadIdShown } from '../../lib/loadRef'
import { autoModeLine, recipientCheckState, autoAlertState } from '../../lib/autoInvoiceStatus'
import { fmtSheetMoment, sheetSortKey, fmtTimestamp, fmtAppInstant } from '@/utils/datetime'

const api = useApi()
const { show: toast } = useToast()
const auth = useAuthStore()
const dashboard = useDashboardStore()
const { isMobile } = useViewport()
const props = defineProps({ jobs: { type: Array, required: true }, headers: { type: Array, required: true }, active: { type: Boolean, default: true } })
watch(() => props.active, v => { if (!v) selectedJob.value = null })
const searchQuery = ref('')
const needsReviewOnly = ref(false)
// Automatic invoice drafts, Super Admin only: the server puts `_autoInvoice` on a
// Super Admin's completed rows while real drafts are on (codes only, worded by
// lib/autoInvoiceStatus.js) and names its mode while it isn't off.
const autoAttentionOnly = ref(false)
const autoMode = computed(() => {
  const m = auth.isSuperAdmin && dashboard.data && dashboard.data.autoInvoice ? dashboard.data.autoInvoice.mode : ''
  return m === 'on' || m === 'shadow' ? m : 'off'
})
const autoChip = (job) => (auth.isSuperAdmin && job ? autoInvoiceRowChip(job) : null)
const loadRating = ref(0)
const loadIdCol = computed(() => props.headers.find(h => /load.?id|job.?id/i.test(h)) || '')
// Delivery date/time lives in "Completion Date" (stamped when a load is marked
// delivered through the app; equals the final Status Update Date). Loads
// delivered/imported before this tracking have it blank.
const completionCol = computed(() => props.headers.find(h => /completion|complete/i.test(h)) || props.headers.find(h => /status.*update/i.test(h)) || null)

// --- Driver + delivery-date filters (Super Admin) ---------------------------
const driverFilter = ref('') // normalised driver key, '' = all
const fromDate = ref('')     // 'YYYY-MM-DD' from <input type="date">
const toDate = ref('')
const driverCol = computed(() => props.headers.find(h => /driver/i.test(h)) || '')
// Drivers are keyed through normDriver(), the server's own rule. Without its
// whitespace collapse, sheet drift renders "Reuben Brant" and "Reuben  Brant"
// as two separate drivers, each holding half the history.
// Distinct drivers present in the completed loads, keyed on the normalised form
// and labelled with the first spelling seen (original casing preserved).
const driverOptions = computed(() => {
  const col = driverCol.value
  if (!col) return []
  const seen = new Map()
  for (const j of props.jobs) {
    const raw = (j[col] || '').toString().trim()
    const key = normDriver(raw)
    if (!key || seen.has(key)) continue
    seen.set(key, raw.replace(/\s+/g, ' '))
  }
  return [...seen.entries()]
    .map(([key, label]) => ({ key, label }))
    .sort((a, b) => a.label.localeCompare(b.label))
})
const driverLabel = computed(() => (driverOptions.value.find(o => o.key === driverFilter.value) || {}).label || '')

// Sheet timestamp -> 'YYYY-MM-DD', taken VERBATIM off the front of the cell;
// '' when blank or unparseable. The rows on screen, the range filter, the
// downloaded CSV and the server-side export all read this same recorded day, for
// everyone, wherever they open the dashboard.
//
// Deliberately NOT timezone-corrected. Every money path (the P&L, the investor
// payout, invoicing) reads this column's date part literally, so converting it
// here made the same load show one day on this screen and count on another in
// the accounting. Load 990100250 was the live example: stored 7/1, displayed
// Jun 30, and its $1,100 counted in JULY — so a June download listed a load
// whose revenue was not in June.
//
// Correcting the accounting instead was rejected: it would move revenue into a
// closed month (client rule — "if it is already closed and locked by the month
// then follow that date"). So the screen defers to the books.
//
// This costs nothing going forward. Since 2026-08-03 the server stamps business
// time (Houston to 2026-10-08, the app zone, US Eastern, from 2026-10-09), so
// the stored date IS the business day of its time and literal == correct. Only
// pre-cutover evening loads differ, and for those the recorded date is what was
// settled on.
const recordedDay = (v) => {
  const m = String(v || '').trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/)
  if (m) return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`
  const iso = String(v || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})/)
  return iso ? `${iso[1]}-${iso[2]}-${iso[3]}` : ''
}
// Exactly the predicates the export endpoint understands, so the button's
// enabled/disabled state mirrors whether the server would find rows or 404.
const exportMatches = computed(() => {
  let pool = props.jobs
  const dc = driverCol.value
  if (driverFilter.value && dc) pool = pool.filter(j => normDriver(j[dc]) === driverFilter.value)
  const col = completionCol.value
  const from = fromDate.value
  const to = toDate.value
  if (col && (from || to)) {
    pool = pool.filter(j => {
      // 'YYYY-MM-DD' vs 'YYYY-MM-DD', both inclusive. Deliberately a STRING
      // compare against the raw <input type="date"> values — no Date is built
      // from a date-only string on either side, which sidesteps the
      // new Date('2026-07-15')-is-UTC-midnight class of bug outright.
      const day = recordedDay(j[col])
      // Blank completion date (pre-tracking / imported load) can't be shown to
      // fall inside the window, so a date filter excludes it rather than guess.
      if (!day) return false
      return (!from || day >= from) && (!to || day <= to)
    })
  }
  return pool
})
// Both counts over the rows the driver and date filters leave: the same rows a
// toggle narrows, so with no search typed a count is the rows its toggle shows.
const needsReviewCount = computed(() => countNeedsReview(exportMatches.value))
const autoAttentionCount = computed(() => (auth.isSuperAdmin ? exportMatches.value.filter(autoInvoiceNeedsAttention).length : 0))
// One quick filter at a time (lib/completedLoadsFilters.js): pressing one turns the other off.
function pressQuick(which) {
  const next = pressQuickFilter({ review: needsReviewOnly.value, attention: autoAttentionOnly.value }, which)
  needsReviewOnly.value = next.review
  autoAttentionOnly.value = next.attention
}
const filtersActive = computed(() => !!(driverFilter.value || fromDate.value || toDate.value))
function clearFilters() { driverFilter.value = ''; fromDate.value = ''; toDate.value = '' }
// PaginationBar is fed `filteredJobs.length` while the page slice is computed
// over sortedJobs — so every predicate has to live here, not in sortedJobs, or
// the page count silently desyncs from the rows on screen.
// Load ID, or a reference number GET /api/dashboard attached as _refs
// (lib/loadSearch.js); refVia() names the reference a row was found by.
const searchResult = computed(() => {
  let pool = exportMatches.value
  if (needsReviewOnly.value) pool = pool.filter(needsReview)
  if (autoAttentionOnly.value) pool = pool.filter(autoInvoiceNeedsAttention)
  return searchLoads(pool, searchQuery.value, loadIdCol.value)
})
const filteredJobs = computed(() => searchResult.value.rows)
function refVia(job) { return searchResult.value.via.get(job) || null }
// The empty list names what is on: the quick filter, a search, the driver, the dates.
const emptyMessage = computed(() => completedEmptyText({
  review: needsReviewOnly.value,
  attention: autoAttentionOnly.value,
  search: !!searchQuery.value.trim(),
  driver: !!driverFilter.value,
  dates: !!(fromDate.value || toDate.value),
}))
// Order completed loads by delivery date, most recent first; loads with no
// recorded delivery time sort to the bottom.
const sortedJobs = computed(() => {
  const col = completionCol.value
  if (!col) return filteredJobs.value
  // Key on what the Delivery Date column DISPLAYS, not on a resolved instant.
  // The two agree within one era but not across the 2026-08-03 stamp cutover,
  // so sorting by the instant left the table ordered by something no one on
  // screen could read. sheetSortKey is derived the same way fmtSheetMoment
  // renders, so the order always matches the column.
  return [...filteredJobs.value].sort((a, b) => {
    const ka = sheetSortKey(a[col])
    const kb = sheetSortKey(b[col])
    // '' is blank OR unparseable. Pin those last explicitly rather than leaning
    // on '' being the smallest string — that only holds while this sort stays
    // descending, and it is one flipped comparator away from floating every
    // dateless load to the top of the history.
    if (!ka || !kb) return ka === kb ? 0 : (ka ? -1 : 1)
    return kb < ka ? -1 : kb > ka ? 1 : 0
  })
})
const reviewBadgeStyle = {
  display: 'inline-flex', alignItems: 'center', verticalAlign: 'middle',
  marginRight: '0.4rem',
  padding: '1px 6px', fontSize: '0.62rem', fontWeight: '700',
  textTransform: 'uppercase', letterSpacing: '0.04em',
  borderRadius: '4px',
  border: '1px solid #fde68a',
  background: '#fffbeb',
  color: '#92400e',
  whiteSpace: 'nowrap',
}
// 25/page by default with a 10/25/50/100 choice remembered per user
// (lib/loadboardPaging.js) — this tab is the "every load a driver did" history.
// Any filter change re-slices the list, so a carried-over page number can land
// on a blank page (filter while on page 4 → nothing): resetOn snaps back to page 1.
const { page, pageSize, totalPages, paginatedItems, goTo, setSize, sizes } = useLoadboardPaging(sortedJobs, { tab: 'completed', userId: auth.user?.id, resetOn: [searchQuery, needsReviewOnly, driverFilter, fromDate, toDate] })
// The Needs attention toggle re-slices the list like the filters above.
watch(autoAttentionOnly, () => goTo(1))
// A count of 0 leaves a toggle on (its button stays). Losing Super Admin in place
// hides Needs attention and the driver and date bar, so their filters go too.
watch(() => auth.isSuperAdmin, (yes) => { if (!yes) { autoAttentionOnly.value = false; clearFilters() } })

// --- Export ----------------------------------------------------------------
// "Pattern A": a plain same-origin anchor, deliberately no fetch/blob.
//   • useApi() hard-codes a 20s abort and always res.json()s the body, so it
//     cannot carry a file.
//   • A blob download without an explicit `download` attribute saves as a
//     nameless UUID — the bug that hit the investor exports.
// The button is disabled when nothing matches, which is also the case the
// endpoint answers with a 404 JSON body an anchor couldn't intercept anyway.
const canDownload = computed(() => exportMatches.value.length > 0)
const exportWiderThanTable = computed(() => canDownload.value && (!!searchQuery.value.trim() || needsReviewOnly.value || autoAttentionOnly.value))
const downloadTitle = computed(() => {
  if (!canDownload.value) return 'No completed loads match these filters.'
  const who = driverLabel.value ? `every load ${driverLabel.value} delivered` : 'every completed load'
  let when = ''
  if (fromDate.value && toDate.value) when = ` between ${fromDate.value} and ${toDate.value}`
  else if (fromDate.value) when = ` delivered on or after ${fromDate.value}`
  else if (toDate.value) when = ` delivered on or before ${toDate.value}`
  return `Download ${who}${when} (${exportMatches.value.length} load${exportMatches.value.length === 1 ? '' : 's'}).`
})
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
function exportFileName() {
  const parts = ['completed-loads']
  if (driverLabel.value) parts.push(slug(driverLabel.value))
  if (fromDate.value || toDate.value) parts.push(`${fromDate.value || 'start'}_${toDate.value || 'latest'}`)
  return `${parts.join('-')}.csv`
}
function downloadExport() {
  if (!canDownload.value) return
  const params = new URLSearchParams()
  // Send the human spelling, not the normalised key — the server applies the
  // same trim/lowercase/collapse rule on its side.
  if (driverLabel.value) params.set('driver', driverLabel.value)
  if (fromDate.value) params.set('from', fromDate.value)
  if (toDate.value) params.set('to', toDate.value)
  const qs = params.toString()
  const a = document.createElement('a')
  a.href = `/api/loads/completed/export${qs ? `?${qs}` : ''}`
  a.download = exportFileName()
  document.body.appendChild(a)
  a.click()
  a.remove()
}
// Clear/Download moved to scoped CSS classes (.cl-clear / .cl-download) when the
// filter bar became its own surface — the disabled state is :disabled now, so
// the computed style object it needed is gone with it.
const selectedJob = ref(null); const loadDocs = ref([]); const loadingDocs = ref(false)
// The review note's reasons, all but the pickup date (its block says it).
const reviewNoteText = computed(() => (selectedJob.value ? reviewReasonText(selectedJob.value, { pickup: false }) : ''))
// "Mark confirmed" (POST /api/loads/pickup-confirmed): keeps the open load's
// Pickup Appointment as the day the pane shows. It asks first only when the
// pane shows evidence against that day (runPickupConfirm()); cancelling sends
// nothing. On success the badge clears at once, then the lists are read again;
// a refusal stays on screen in the server's words. When the cell's day changed
// since (409 PICKUP_CHANGED) the lists are read again too and the pane takes
// its refreshed row.
const canConfirmPickup = computed(() => auth.isSuperAdmin || auth.user?.role === 'Dispatcher')
const pickupMarking = ref(false)
const pickupMarkError = ref('')
const pickupPrompt = ref(null)
let pickupPromptAnswer = null
function askPickup(prompt) {
  return new Promise((resolve) => { pickupPromptAnswer = resolve; pickupPrompt.value = prompt })
}
function answerPickupPrompt(yes) {
  const answer = pickupPromptAnswer
  pickupPromptAnswer = null
  pickupPrompt.value = null
  if (answer) answer(yes)
}
watch(() => selectedJob.value && selectedJob.value._rowIndex, () => { pickupMarkError.value = ''; answerPickupPrompt(false) })
async function markPickupConfirmed() {
  const job = selectedJob.value
  if (!job || pickupMarking.value || pickupPrompt.value) return
  pickupMarkError.value = ''
  const same = () => selectedJob.value && selectedJob.value._rowIndex === job._rowIndex
  let changed = false
  try {
    const run = await runPickupConfirm(job, loadIdCol.value, {
      ask: askPickup,
      post: (url, body) => { pickupMarking.value = true; return api.post(url, body) },
    })
    if (!run.sent) return
    if (same()) selectedJob.value = withoutPickupReview(selectedJob.value)
    toast(pickupConfirmedToast(run.res), 'success')
  } catch (err) {
    changed = pickupChanged(err)
    if (same()) pickupMarkError.value = pickupConfirmErrorText(err)
    if (!changed) return
  } finally {
    pickupMarking.value = false
  }
  try { await dashboard.refresh() } catch { /* the socket refresh will catch up */ }
  await nextTick()
  if (!same()) return
  if (changed) {
    const row = freshPane(selectedJob.value, props.jobs)
    if (row) selectedJob.value = row
    return
  }
  const fresh = freshReview(selectedJob.value, props.jobs)
  if (fresh) selectedJob.value = { ...selectedJob.value, _review: fresh }
}
// The server's note when it lists a withheld load's documents by type and time only.
const docsWithheldNote = ref('')
// --- Document management (Super Admin + Dispatcher) -------------------------
// Same pair that can upload can delete: a POD gets attached here on the driver's
// behalf, so whoever attached the wrong one has to be able to take it back off.
// Super Admin only, per the owner — POD upload and delete on a completed load
// are both restricted, and the server enforces the same on DELETE. Dispatchers
// keep the upload affordance on ACTIVE loads, which predates this and is where
// they attach a POD that arrived by email mid-haul.
const canManageDocs = computed(() => auth.isSuperAdmin)
const deletingDocId = ref(null)
const docError = ref('')
// 'blocked' = refused on a business rule (the 409 last-POD guard) rather than
// broken; amber reads as "not allowed", red as "something went wrong".
const docErrorKind = ref('error')
const docErrorStyle = computed(() => ({
  marginBottom: '0.6rem',
  padding: '0.5rem 0.7rem',
  borderRadius: '6px',
  fontSize: '0.78rem',
  fontWeight: '600',
  lineHeight: '1.4',
  background: docErrorKind.value === 'blocked' ? '#fffbeb' : '#fef2f2',
  color: docErrorKind.value === 'blocked' ? '#92400e' : '#991b1b',
  border: '1px solid ' + (docErrorKind.value === 'blocked' ? '#fde68a' : '#fecaca'),
}))
// DocumentUpload posts the driver name with the doc so the upload is attributed
// to whoever ran the load, not the admin clicking the button.
const selectedJobDriverName = computed(() => {
  if (!selectedJob.value) return ''
  const c = props.headers.find(h => /driver/i.test(h))
  return c ? (selectedJob.value[c] || '').toString().trim() : ''
})
async function refreshDocs() {
  if (!loadRefValue.value) return
  try {
    const r = await api.get(`/api/documents/${encodeURIComponent(loadRefValue.value)}`)
    loadDocs.value = r.documents || []
    docsWithheldNote.value = r.documentsWithheld ? (r.note || 'A Super Admin can open these documents.') : ''
  } catch {
    // Keep the existing list on a transient failure — the upload/delete that
    // triggered this already succeeded server-side.
  }
}
// Confirm names the file: these are near-identical machine names
// (9900308_POD_1785763065469.pdf), so "are you sure?" alone doesn't tell you
// which of three PODs is about to go.
async function confirmDeleteDoc(doc) {
  if (!doc || !doc.id || deletingDocId.value) return
  const label = doc.file_name || `this ${doc.type || 'document'}`
  const kind = (doc.type || 'document').toUpperCase() === 'POD' ? 'POD' : (doc.type || 'document')
  const ok = window.confirm(
    `Delete ${label}?\n\n` +
    `It will be removed from load ${loadIdValue.value || 'this load'}. ` +
    `If this is the ${kind} backing the invoice, someone has to re-upload it before the load can be billed.`
  )
  if (!ok) return
  deletingDocId.value = doc.id
  docError.value = ''
  try {
    await api.del(`/api/documents/${encodeURIComponent(doc.id)}`)
    await refreshDocs()
    toast(`${doc.type || 'Document'} deleted`)
  } catch (err) {
    // The server owns the "would this load stop being invoiceable?" rule and
    // returns 409 with a human explanation. Surface its words verbatim —
    // flattening that to "Delete failed" hides the only useful part.
    // useApi only falls back to "Request failed (NNN)" when the response wasn't
    // JSON (e.g. the route isn't deployed yet); name the file in that case so
    // a bare status code isn't the whole message.
    const serverSaid = err && err.data && err.data.error
    docErrorKind.value = err && err.status === 409 ? 'blocked' : 'error'
    docError.value = serverSaid
      ? String(err.data.error)
      : `Couldn't delete ${label} — ${(err && err.message) || 'please try again.'}`
  } finally {
    deletingDocId.value = null
  }
}
// The planned lane for the one map, from LoadHaulSection's /haul read.
const plannedLane = ref({ status: 'loading' })
function onPlannedLane(lane) { plannedLane.value = lane }
async function openDetail(job) {
  selectedJob.value = { ...job }; loadDocs.value = []; loadingDocs.value = true; loadRating.value = 0; draftResult.value = null; autoActionResult.value = null
  triumphResult.value = null; triumphFollow += 1; triumphLate.value = false
  plannedLane.value = { status: 'loading' }
  docError.value = ''; deletingDocId.value = null; docsWithheldNote.value = ''
  previewOpen.value = false; previewData.value = null; approvedDraft.value = null
  // The load's key when its Load ID is withheld from this user, else its ID (loadRef()).
  const lc = props.headers.find(h => /load.?id|job.?id/i.test(h)); const lid = loadRef(job, lc).trim()
  const p = []
  if (lid) p.push(api.get(`/api/documents/${encodeURIComponent(lid)}`).then(r => { loadDocs.value = r.documents || []; docsWithheldNote.value = r.documentsWithheld ? (r.note || 'A Super Admin can open these documents.') : '' }).catch(() => {}))
  if (lid) p.push(api.get(`/api/load-ratings/${encodeURIComponent(lid)}`).then(r => { loadRating.value = r.rating || 0 }).catch(() => {}))
  // Super Admin only, like the route: anyone else would only collect a 403.
  if (lid && auth.isSuperAdmin) p.push(api.get(`/api/loads/${encodeURIComponent(lid)}/invoice-draft`).then(r => { approvedDraft.value = r.draft || null }).catch(() => {}))
  const hasLatCol = props.headers.some(h => /origin.*lat|pickup.*lat|dest.*lat|drop.*lat/i.test(h))
  if (!hasLatCol && lid) p.push(api.get(`/api/geocode/load/${encodeURIComponent(lid)}`).then(g => {
    if (g.originLat) { selectedJob.value['Origin Lat'] = g.originLat; selectedJob.value['Origin Lng'] = g.originLng }
    if (g.destLat) { selectedJob.value['Dest Lat'] = g.destLat; selectedJob.value['Dest Lng'] = g.destLng }
  }).catch(() => {}))
  await Promise.all(p); loadingDocs.value = false
}
async function submitRating(r) {
  if (!selectedJob.value) return
  const dc = props.headers.find(h => /driver/i.test(h)); const dn = dc ? (selectedJob.value[dc] || '').trim() : ''
  const lid = loadRefValue.value.trim()
  if (!lid || !dn) return
  try { await api.put(`/api/load-ratings/${encodeURIComponent(lid)}`, { rating: r, driverName: dn }); loadRating.value = r } catch {}
}
const mapHeaders = computed(() => {
  const h = [...props.headers]
  if (selectedJob.value && selectedJob.value['Origin Lat'] && !h.some(c => /origin.*lat/i.test(c))) h.push('Origin Lat', 'Origin Lng', 'Dest Lat', 'Dest Lng')
  return h
})
const brokerSourceCol = computed(() => props.headers.find(h => /broker/i.test(h)) || null); const phoneSourceCol = computed(() => props.headers.find(h => /phone/i.test(h)) || null)
// See JobBoardTab/ActiveLoadsTab \u2014 swap the first origin/dest column for the
// synthetic Pickup/Drop-off labels that render the two-line clean address.
const ORIGIN_KW_RE = /origin|pickup|shipper/i
const DEST_KW_RE = /dest|drop|receiver|delivery/i
const displayCols = computed(() => {
  const kw = ['load', 'status', 'driver', 'origin', 'pickup', 'destination', 'drop', 'rate']
  const m = []
  for (const k of kw) { const c = props.headers.find(h => new RegExp(k, 'i').test(h) && !m.includes(h)); if (c) m.push(c) }
  const base = (m.length < 3 ? props.headers.slice(0, 8) : m)
    .filter(c => c !== brokerSourceCol.value && c !== phoneSourceCol.value && !/lat|lng|lon/i.test(c))
  const out = []
  let pickupDone = false
  let dropDone = false
  for (const col of base) {
    if (!pickupDone && ORIGIN_KW_RE.test(col) && !/lat|lng|lon|date|time|appt|eta/i.test(col)) { out.push('Pickup'); pickupDone = true; continue }
    if (!dropDone && DEST_KW_RE.test(col) && !/lat|lng|lon|date|time|appt|eta/i.test(col)) { out.push('Drop-off'); dropDone = true; continue }
    out.push(col)
  }
  if (!pickupDone) out.splice(Math.min(3, out.length), 0, 'Pickup')
  if (!dropDone) out.splice(Math.min(4, out.length), 0, 'Drop-off')
  out.push('Delivery Date') // actual delivery date/time as the last column (replaces the old Assigned Date)
  return out
})
// Delivery date/time. The stored value is a bare wall clock, so fmtSheetMoment
// prints it WITHOUT conversion — the same basis as recordedDay() above, so the
// date in this column can never disagree with the date the row filters,
// exports, and gets paid on.
//
// It used to resolve the stamp to a true instant and re-render it in Houston.
// That was more "correct" in isolation and wrong in context: it silently
// disagreed with the accounting for pre-cutover evening loads. One column that
// matches the books beats two columns that argue.
//
// A bare stamp gets no zone label either, because the stored text names no
// zone and its zone depends on its era (UTC, Houston, then the app zone) —
// asserting "EDT" over a legacy UTC stamp would be a confident lie.
// fmtSheetMoment labels only a value that actually carries a zone, so that
// stays true without a special case here.
const fmtDeliveryDate = (v) => fmtSheetMoment(v)
// Document upload time. GET /api/documents/:loadId serves uploaded_at as ISO with
// 'Z', so this is a true instant. Never swap in a raw SQLite stamp: those are UTC
// with no zone marker and the browser reads them as local, landing hours early.
const fmtUploaded = (t) => fmtTimestamp(t)
function cellValue(j, c) { if (c === 'Pickup') return j._pickupLocation || '\u2014'; if (c === 'Drop-off') return j._dropLocation || '\u2014'; if (c === 'Delivery Date') return fmtDeliveryDate(completionCol.value ? j[completionCol.value] : ''); const v = j[c] || ''; const p = parseJsonCell(v); return p ? (p.Name || p.name || Object.values(p).filter(Boolean).join(' \u2022 ')) : v }
function addrStreet(j, c) { return c === 'Pickup' ? j._pickupStreet : j._dropStreet }
function addrCsz(j, c) { return c === 'Pickup' ? j._pickupLocation : j._dropLocation }
const sectionPatterns = [
  { title: 'Load Information', test: /load|job|id|status|driver|truck|trailer|equipment|type|commodity|weight|miles|details/i, wide: /details|commodity/i },
  { title: 'Route', test: /origin|pickup|shipper|dest|drop|receiver|delivery|consignee|city|state|zip|address|location/i, wide: /address/i },
  { title: 'Schedule', test: /date|time|pickup.*date|delivery.*date|appointment|eta|scheduled/i },
  { title: 'Financials', test: /rate|amount|revenue|pay|charge|price|cost|invoice|total/i },
]
// Hide the raw Pickup/Drop-off Address columns from the detail sections — the
// "Pickup & Drop-off" block above already shows them two-line, so repeating the
// single-line raw value in the Route section is redundant.
const hiddenCols = /broker|phone|email|contact|contract|address/i
const loadIdValue = computed(() => { if (!selectedJob.value) return ''; const c = props.headers.find(h => /load.?id|job.?id/i.test(h)); return c ? selectedJob.value[c] || '' : '' })
// The Dispatcher Load ID plan (PR 2), as in Active Loads: every per-load call names
// the load by loadRef() (its key when this user is served its Load ID withheld, else
// the ID); the screen shows loadIdShown() ("[contact withheld]" for an ID that is
// only contact, served blank). The Super Admin-only invoice draft and rate-con PDF
// keep the served ID: a Super Admin is never served a key.
const loadRefValue = computed(() => (selectedJob.value ? loadRef(selectedJob.value, loadIdCol.value) : ''))
const loadIdShownValue = computed(() => (selectedJob.value ? loadIdShown(selectedJob.value, loadIdCol.value) : ''))

// --- Draft Invoice Email (every broker) ------------------------------------
// One-click: the backend pulls the rate-con from Drive, generates the invoice,
// attaches the POD, validates the trailer, and saves a Gmail draft. The button
// shows on every completed load — the broker (and therefore the recipient and
// the "Invoice To" block) is resolved server-side, which stays the authority
// on whether a given load can actually be invoiced.
const drafting = ref(false)
// { tone: 'ok' | 'warn' | 'error', msg: string, warnings?: string[] } | null
const draftResult = ref(null)
// Review-before-draft: the button now runs a dryRun preview and opens a review
// modal; the real Gmail draft is only created on "Approve & Create Draft".
const previewOpen = ref(false)
const previewData = ref(null) // dryRun response, or null
const approvedDraft = ref(null) // GET /invoice-draft row, or null
// POD row's drive_url (same-origin /uploads path or a Drive link) for the preview.
const podUrl = computed(() => {
  const pod = loadDocs.value.find(d => (d.type || '').toUpperCase() === 'POD')
  return pod && pod.drive_url ? pod.drive_url : null
})
// When the Gmail draft for this load's invoice was created: the app zone
// (APP_TIMEZONE, US Eastern) with a visible zone label, never the viewer's zone
// — the owner and the developer share one login. created_at is ISO ...Z (see
// load_invoice_drafts).
//
// NOTE: scoped strictly to this draft timestamp. `recordedDay` / `fmtDeliveryDate`
// in this file handle sheet-sourced wall-clock dates, which are a different
// problem — do not fold them into this pattern.
function fmtDraftDate(ts) {
  if (!ts) return ''
  return fmtAppInstant(ts, {
    month: 'numeric', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true,
    fallback: String(ts),
  })
}
const approvedLineStyle = {
  marginTop: '0.5rem', display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap',
  fontSize: '0.75rem', fontWeight: '600', color: '#166534',
  background: '#f0fdf4', border: '1px solid #bbf7d0', borderRadius: '6px',
  padding: '0.35rem 0.6rem',
}
const reviewLinkStyle = computed(() => ({
  background: 'transparent', border: 'none', padding: '0',
  color: '#0f2847', fontWeight: '700', fontFamily: 'inherit', fontSize: '0.75rem',
  textDecoration: 'underline', cursor: drafting.value ? 'not-allowed' : 'pointer',
  opacity: drafting.value ? 0.6 : 1,
}))
const draftBtnStyle = computed(() => ({
  marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: '0.35rem',
  padding: '0.4rem 0.8rem', fontSize: '0.78rem', fontWeight: '700', borderRadius: '6px',
  border: '1px solid #0f2847', background: drafting.value ? '#64748b' : '#0f2847', color: '#fff',
  fontFamily: 'inherit', whiteSpace: 'nowrap', cursor: drafting.value ? 'not-allowed' : 'pointer',
  opacity: drafting.value ? 0.85 : 1, transition: 'all 0.15s',
}))
// Green: a draft is in Gmail. Amber: the invoice was made but something needs a
// look — no draft was created, or the draft came back with a warning. Red: failed.
const DRAFT_TONES = {
  ok: { background: '#f0fdf4', color: '#166534', border: '#bbf7d0' },
  warn: { background: '#fffbeb', color: '#92400e', border: '#fde68a' },
  error: { background: '#fef2f2', color: '#991b1b', border: '#fecaca' },
}
const draftMsgStyle = computed(() => {
  const t = DRAFT_TONES[draftResult.value && draftResult.value.tone] || DRAFT_TONES.error
  return {
    marginTop: '0.5rem', fontSize: '0.78rem', fontWeight: '600',
    padding: '0.4rem 0.6rem', borderRadius: '6px',
    background: t.background, color: t.color, border: '1px solid ' + t.border,
  }
})
// Runs a dryRun (no draft, no invoice number burned) and opens the review modal.
// Doubles as the "Review" re-open for an already-approved draft.
async function draftInvoice() {
  if (!auth.isSuperAdmin || !loadIdValue.value || drafting.value) return
  drafting.value = true; draftResult.value = null
  try {
    // The preview does the same heavy work as approve (Sheets + Drive + Gemini +
    // Puppeteer), so give it the same 60s budget as the approve POST.
    const r = await api.post(`/api/loads/${encodeURIComponent(loadIdValue.value)}/draft-invoice?dryRun=1`, {}, { timeout: 60000 })
    // `needsTotal: true` — no rate on the rate-con AND nothing in the sheet's
    // Payment column, so the server could derive no invoice total. It answers 200
    // with total:"", totalSource:"unknown" and an EMPTY invoicePdfBase64 (it never
    // renders a $0.00 PDF), and the review modal collects the figure by hand.
    //
    // This used to 422 INVOICE_TOTAL_UNKNOWN *before* the dryRun returned, so the
    // modal never opened — in exactly the situation the editable review exists
    // for, since typing the total in is the only remaining way to invoice a
    // delivered load whose month is closed. Open it unchanged; the response is a
    // normal preview that happens to be missing one field.
    previewData.value = r
    previewOpen.value = true
  } catch (e) {
    // A server still on the pre-relaxation build answers 422 here. Say what to do
    // instead of echoing "Invoice total unknown", which reads as a dead end.
    const msg = e && e.code === 'INVOICE_TOTAL_UNKNOWN'
      ? 'No invoice total could be derived — this load has no rate on its rate-con and no Payment in Job Tracking. Add the Payment on this load in Data Manager (Job Tracking), then try again.'
      : (e && e.message) || 'Failed to prepare the invoice preview.'
    draftResult.value = { tone: 'error', msg }
  } finally {
    drafting.value = false
  }
}
// The review modal's approve succeeded: say what it produced, close the preview,
// and refresh the persistent approved-draft line.
//
// ⚠️ Success is not always a draft. A server with no mail account configured
// answers 200 with `preview: true`: the invoice (and its number) was generated,
// but NO Gmail draft exists and no draft record was written. Telling the
// dispatcher "Draft ready in Gmail" there sends them to look for an email that
// was never made. The refresh below still runs and simply finds no new row.
async function onDraftApproved(payload) {
  previewOpen.value = false
  const warnings = Array.isArray(payload.warnings) ? payload.warnings : []
  draftResult.value = payload.preview === true
    ? {
        tone: 'warn',
        msg: `Invoice ${payload.invoiceId} was generated, but no Gmail draft was created — this server has no mail account configured.`,
        warnings,
      }
    : {
        // A draft that came back with a warning (e.g. its invoice # is already on
        // another load's draft) still exists — amber, so the warning is read.
        tone: warnings.length ? 'warn' : 'ok',
        msg: `✓ Draft ready in Gmail (invoice ${payload.invoiceId}). Verify the details, then send.`,
        warnings,
      }
  const lid = loadIdValue.value
  if (!lid || !auth.isSuperAdmin) return
  try {
    const r = await api.get(`/api/loads/${encodeURIComponent(lid)}/invoice-draft`)
    approvedDraft.value = r.draft || null
  } catch { /* keep the success banner even if the refresh fails */ }
}
// The preview's Approve while real automatic drafts are on: the job may have
// drafted this load since its dialog opened, so the latest draft is read again
// and one made meanwhile needs a yes (recheckLoadDrafts()).
async function beforeApproveDraft() {
  if (!auth.isSuperAdmin || !loadIdValue.value) return { go: false, asked: false }
  const lid = loadIdValue.value
  const r = await recheckLoadDrafts({
    known: approvedDraft.value,
    readLatest: async () => (await api.get(`/api/loads/${encodeURIComponent(lid)}/invoice-draft`)).draft || null,
    confirm: (text) => window.confirm(text),
  })
  // The dialog's draft line then shows the draft made meanwhile, whatever the answer.
  if (r.asked && r.latest) approvedDraft.value = r.latest
  return r
}

// --- Automatic invoice drafts (Super Admin only) -----------------------------
const selectedAutoChip = computed(() => autoChip(selectedJob.value))
const autoBusy = ref(false)
// { tone: 'ok' | 'error', msg: string } | null
const autoActionResult = ref(null)
// Mark checked (a draft whose load changed) or Try again (a load that needs
// attention). The server re-reads the claim; the dashboard read after it brings
// the row's own status back.
async function autoInvoiceAction(kind) {
  if (!auth.isSuperAdmin || !loadRefValue.value || autoBusy.value) return
  const status = selectedJob.value && selectedJob.value._autoInvoice
  const ask = kind === 'retry' ? tryAgainConfirmText(status) : ''
  if (ask && !window.confirm(ask)) return
  autoBusy.value = true; autoActionResult.value = null
  try {
    await api.post(`/api/auto-invoice/loads/${encodeURIComponent(loadRefValue.value)}/${kind === 'checked' ? 'checked' : 'retry'}`, {})
    if (selectedJob.value) {
      selectedJob.value = { ...selectedJob.value, _autoInvoice: kind === 'checked' ? { ...status, changed: [] } : { state: 'queued', code: '', invoiceId: '', changed: [] } }
    }
    autoActionResult.value = { tone: 'ok', msg: kind === 'checked' ? 'Marked checked.' : tryAgainDoneText(status) }
    dashboard.refresh().catch(() => {})
  } catch (e) {
    autoActionResult.value = { tone: 'error', msg: (e && e.message) || 'That did not go through. Try again.' }
  } finally {
    autoBusy.value = false
  }
}

// Factored loads (Triumph): the row's `_factoring` after a change, then a refresh.
function onFactoringChanged(patch) {
  if (selectedJob.value && patch) selectedJob.value = { ...selectedJob.value, _factoring: patch }
  triumphResult.value = null
  dashboard.refresh().catch(() => {})
}

// Process with Triumph (Super Admin): the button beside Draft Invoice Email shows only where the
// server says the press would take the load (`_factoring.canProcess`). One press, no question;
// the tile line then says where the load stands. Try again only where the server offers it.
const triumphPressing = ref(false)
const triumphRetrying = ref(false)
// A press's or a Try again's own refusal, in the server's words, until the load is opened again.
const triumphResult = ref(null)
// Bumped on each load opened, so a follow-up read for another load stops.
let triumphFollow = 0
// The last follow-up read found the load still on its way: its line says so until it moves.
const triumphLate = ref(false)
const showProcessButton = computed(() => Boolean(auth.isSuperAdmin && selectedJob.value && canProcess(selectedJob.value._factoring)))
const selectedTriumphTile = computed(() => (auth.isSuperAdmin && selectedJob.value
  ? triumphTile(selectedJob.value._factoring, { formatTime: (t) => fmtDraftDate(t), late: triumphLate.value })
  : null))
const selectedTriumphSteps = computed(() => (auth.isSuperAdmin && selectedJob.value
  ? triumphSteps(selectedJob.value._factoring, { formatTime: (t) => fmtDraftDate(t) })
  : []))
// The open load's `_factoring` as the dashboard now reads it.
function freshFactoring() {
  const key = loadRefValue.value
  const row = key ? props.jobs.find((j) => loadRef(j, loadIdCol.value) === key) : null
  if (row && row._factoring && selectedJob.value) selectedJob.value = { ...selectedJob.value, _factoring: row._factoring }
}
// Every read of the dashboard (this tab's, another pane's write, the Triumph job's own word): the
// open load's Triumph line and factoring box take the fresh row, so they follow by themselves.
watch(() => props.jobs, () => freshFactoring())
// While the tile says "Sending to Triumph…", the dashboard is read again a few times, so it can
// say "Sent to Triumph" with no reload. It stops once the load or the tile changes.
async function followTile() {
  const mine = ++triumphFollow
  triumphLate.value = false
  for (const ms of [8000, 20000, 45000, 90000]) {
    await new Promise((resolve) => setTimeout(resolve, ms))
    if (mine !== triumphFollow || !selectedJob.value) return
    try { await dashboard.refresh() } catch { /* the next read catches up */ }
    if (mine !== triumphFollow || !selectedJob.value) return
    freshFactoring()
    const f = selectedJob.value && selectedJob.value._factoring
    if (!f || !['queued', 'working'].includes(f.triumphState)) return
  }
  if (mine === triumphFollow) triumphLate.value = true
}
async function processWithTriumph() {
  if (!auth.isSuperAdmin || !loadRefValue.value || triumphPressing.value) return
  triumphPressing.value = true; triumphResult.value = null
  try {
    const r = await api.post('/api/factoring/process-with-triumph', { loadId: loadRefValue.value })
    if (selectedJob.value && r && r.factoring) selectedJob.value = { ...selectedJob.value, _factoring: r.factoring }
    followTile()
  } catch (e) {
    const out = pressFailure(e)
    triumphResult.value = { tone: out.tone, text: out.text }
    if (selectedJob.value && selectedJob.value._factoring) selectedJob.value = { ...selectedJob.value, _factoring: { ...selectedJob.value._factoring, canProcess: false } }
    // A second press, or one with no clear answer, may be on its way: the load's own line is read.
    if (out.kind !== 'refused') showTrueTile()
    else dashboard.refresh().catch(() => {})
  } finally {
    triumphPressing.value = false
  }
}
// After a second press or an unconfirmed one: the dashboard read again, and once the load's own
// Triumph line reads, it takes the place of the words above (it may say "Sending to Triumph…").
async function showTrueTile() {
  const mine = ++triumphFollow
  try { await dashboard.refresh() } catch { return }
  if (mine !== triumphFollow || !selectedJob.value) return
  freshFactoring()
  if (selectedTriumphTile.value) triumphResult.value = null
  const f = selectedJob.value && selectedJob.value._factoring
  if (f && ['queued', 'working'].includes(f.triumphState)) followTile()
}
async function retryTriumph() {
  if (!auth.isSuperAdmin || !loadRefValue.value || triumphRetrying.value) return
  triumphRetrying.value = true; triumphResult.value = null
  try {
    const r = await api.post('/api/factoring/triumph-retry', { loadId: loadRefValue.value })
    if (selectedJob.value && r && r.factoring) selectedJob.value = { ...selectedJob.value, _factoring: r.factoring }
    followTile()
  } catch (e) {
    triumphResult.value = { tone: 'bad', text: (e && Number(e.status) >= 400 && e.message) || "Try again didn't get an answer. Reload the load to see where it stands." }
  } finally {
    triumphRetrying.value = false
  }
}

// A Draft Invoice press whose Gmail draft may be there (`_draftInflight`).
const selectedInflight = computed(() => (auth.isSuperAdmin && selectedJob.value ? inflightLine(selectedJob.value._draftInflight) : null))
const inflightBusy = ref(false)
const inflightResult = ref(null)
const inflightAsk = ref(false)
const inflightReason = ref('')
watch(() => loadRefValue.value, () => { inflightResult.value = null; inflightAsk.value = false; inflightReason.value = '' })
async function checkGmail(answer = '') {
  if (!auth.isSuperAdmin || !loadRefValue.value || inflightBusy.value) return
  const d = selectedJob.value && selectedJob.value._draftInflight
  inflightBusy.value = true; inflightResult.value = null
  try {
    const body = { invoiceId: d && d.invoiceId, ...(answer ? { answer, reason: reasonInput(inflightReason.value) } : {}) }
    const r = await api.post(`/api/loads/${encodeURIComponent(loadRefValue.value)}/invoice-draft-inflight/resolve`, body)
    if (selectedJob.value) selectedJob.value = { ...selectedJob.value, _draftInflight: undefined }
    inflightAsk.value = false; inflightReason.value = ''
    inflightResult.value = { tone: 'ok', msg: r.found ? `Invoice #${r.invoiceId} is in Gmail: recorded as this load's draft.` : `Invoice #${r.invoiceId} is not in Gmail: its number was given up. You can draft again.` }
    dashboard.refresh().catch(() => {})
  } catch (e) {
    if (e && e.code === 'ANSWER_REQUIRED') inflightAsk.value = true
    inflightResult.value = { tone: 'error', msg: (e && e.message) || 'That did not go through. Try again.' }
  } finally {
    inflightBusy.value = false
  }
}

const autoSettingsOpen = ref(false)
const autoSettingsLoading = ref(false)
const autoSettingsSaving = ref(false)
const autoSettingsError = ref('')
const autoSettingsProblem = ref('')
// True once this opening's read worked: Save and the lists wait for it.
const autoSettingsRead = ref(false)
const autoConfirmedText = ref('')
const autoOptOutText = ref('')
const autoSettingsCanSave = computed(() => canSaveAutoSettings({ read: autoSettingsRead.value, loading: autoSettingsLoading.value, saving: autoSettingsSaving.value }))
// Automatic sending as this opening's read gave it; null while sending is off.
const autoSend = ref(null)
const autoSendStopping = ref(false)
// The billing email check as this opening's read gave it; null when it has nothing to say.
const autoRecipientCheck = ref(null)
const recipientCheckView = computed(() => recipientCheckState(autoRecipientCheck.value))
// No alert address on the server, as this opening's read said: display only.
const autoAlerts = ref(null)
const alertsView = computed(() => autoAlertState(autoAlerts.value))
const autoSendView = computed(() => autoSendState(autoSend.value, autoRecipientCheck.value))
const autoModeText = computed(() => autoModeLine(autoMode.value, { sending: Boolean(autoSendView.value), check: autoRecipientCheck.value }))
async function stopAutoSend() {
  if (!auth.isSuperAdmin || !autoSendView.value || !autoSendView.value.canStop || autoSendStopping.value) return
  if (!window.confirm(AUTO_SEND_STOP_CONFIRM)) return
  autoSendStopping.value = true; autoSettingsError.value = ''
  try {
    const r = await api.post('/api/auto-invoice/send/stop', {})
    autoSend.value = { ...autoSend.value, stopped: (r && r.stopped) || { at: '', reason: 'STOPPED_BY_ADMIN' } }
    toast('Automatic sending stopped')
  } catch (e) {
    autoSettingsError.value = (e && e.message) || 'Sending could not be stopped. Try again.'
  } finally {
    autoSendStopping.value = false
  }
}
// One domain per line; commas and spaces separate them too. The server checks each.
const domainList = (text) => String(text || '').split(/[\s,;]+/).filter(Boolean)
async function openAutoSettings() {
  if (!auth.isSuperAdmin || autoSettingsLoading.value) return
  autoSettingsOpen.value = true; autoSettingsError.value = ''; autoSettingsProblem.value = ''; autoSettingsLoading.value = true
  // Nothing from an earlier opening is kept: lists saved without this read would
  // replace the stored ones (the opt-outs among them).
  autoSettingsRead.value = false; autoConfirmedText.value = ''; autoOptOutText.value = ''; autoSend.value = null; autoRecipientCheck.value = null; autoAlerts.value = null
  try {
    const s = await api.get('/api/auto-invoice/settings')
    autoSend.value = s && s.send && typeof s.send === 'object' ? s.send : null
    autoRecipientCheck.value = s && s.recipientCheck && typeof s.recipientCheck === 'object' ? s.recipientCheck : null
    autoAlerts.value = s && s.alerts && typeof s.alerts === 'object' ? s.alerts : null
    autoConfirmedText.value = (s.confirmedBrokerDomains || []).join('\n')
    autoOptOutText.value = (s.optOutDomains || []).join('\n')
    if (s.unreadable) autoSettingsProblem.value = AUTO_INVOICE_REASONS.SETTINGS_UNREADABLE.text
    else if (Array.isArray(s.dropped) && s.dropped.length) autoSettingsProblem.value = `Ignored until saved again: ${s.dropped.map((x) => x.domain).join(', ')}.`
    autoSettingsRead.value = true
  } catch (e) {
    autoSettingsError.value = (e && e.message) || 'The settings could not be read.'
  } finally {
    autoSettingsLoading.value = false
  }
}
async function saveAutoSettings() {
  if (!auth.isSuperAdmin || !canSaveAutoSettings({ read: autoSettingsRead.value, loading: autoSettingsLoading.value, saving: autoSettingsSaving.value })) return
  autoSettingsSaving.value = true; autoSettingsError.value = ''
  try {
    await api.put('/api/auto-invoice/settings', { confirmedBrokerDomains: domainList(autoConfirmedText.value), optOutDomains: domainList(autoOptOutText.value) })
    autoSettingsOpen.value = false
    toast('Automatic draft settings saved')
    dashboard.refresh().catch(() => {})
  } catch (e) {
    autoSettingsError.value = (e && e.message) || 'The settings could not be saved.'
  } finally {
    autoSettingsSaving.value = false
  }
}
const detailSections = computed(() => {
  if (!selectedJob.value) return []; const used = new Set(); const secs = []
  for (const c of props.headers) { if (hiddenCols.test(c)) used.add(c) }
  for (const sp of sectionPatterns) { const f = []; for (const c of props.headers) { if (used.has(c)) continue; if (sp.test.test(c)) { used.add(c); f.push({ col: c, value: detailValue(selectedJob.value, c), wide: sp.wide ? sp.wide.test(c) : false }) } }; secs.push({ title: sp.title, fields: f }) }
  const rem = []; for (const c of props.headers) { if (used.has(c)) continue; rem.push({ col: c, value: detailValue(selectedJob.value, c), wide: false }) }
  if (rem.length) secs.push({ title: 'Other Details', fields: rem }); return secs.filter(s => s.fields.length > 0)
})
</script>

<style scoped>
/* The reference a search matched (Order #, PO #, ...), under the Load ID. */
.ref-chip {
  display: block;
  width: fit-content;
  margin-top: 0.2rem;
  padding: 0.05rem 0.4rem;
  border-radius: 4px;
  background: #eef2ff;
  color: #3730a3;
  font-size: 0.7rem;
  font-weight: 600;
  line-height: 1.4;
  white-space: nowrap;
}
/* Needs Review and Needs attention: one look for both, "on" filled so the one
   that is on reads at a glance (aria-pressed says it to a screen reader). */
.quick-toggle {
  display: inline-flex; align-items: center; white-space: nowrap;
  padding: 0.4rem 0.75rem; font-size: 0.75rem; font-weight: 600; font-family: inherit;
  border-radius: 6px; cursor: pointer; transition: all 0.15s;
  border: 1px solid #d1d5db; background: #ffffff; color: #374151;
}
.quick-toggle--on { border-color: #0f2847; background: #0f2847; color: #fff; }
.quick-toggle:focus-visible { outline: 2px solid #38bdf8; outline-offset: 1px; }
/* Automatic invoice drafts (Super Admin only): the row chip, the dialog line and
   the settings dialog. Tones: ok, warn, bad, muted. */
.auto-chip {
  display: block;
  width: fit-content;
  margin-top: 0.2rem;
  padding: 0.05rem 0.4rem;
  border-radius: 4px;
  border: 1px solid #e2e8f0;
  background: #f8fafc;
  color: #475569;
  font-size: 0.7rem;
  font-weight: 600;
  line-height: 1.4;
  white-space: nowrap;
}
.auto-chip--ok { background: #f0fdf4; color: #166534; border-color: #bbf7d0; }
.auto-chip--warn { background: #fffbeb; color: #92400e; border-color: #fde68a; }
.auto-chip--bad { background: #fef2f2; color: #991b1b; border-color: #fecaca; }
.auto-line {
  margin-top: 0.5rem; display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap;
  padding: 0.35rem 0.6rem; border-radius: 6px; font-size: 0.75rem; line-height: 1.4;
  border: 1px solid #e2e8f0; background: #f8fafc; color: #475569;
}
.auto-line--ok { background: #f0fdf4; color: #166534; border-color: #bbf7d0; }
.auto-line--warn { background: #fffbeb; color: #92400e; border-color: #fde68a; }
.auto-line--bad { background: #fef2f2; color: #991b1b; border-color: #fecaca; }
.auto-line-text { flex: 1 1 16rem; min-width: 0; }
.auto-line-btn {
  padding: 0.2rem 0.6rem; font-size: 0.72rem; font-weight: 700; font-family: inherit;
  border-radius: 6px; border: 1px solid currentColor; background: #fff; color: inherit;
  cursor: pointer; white-space: nowrap;
}
.auto-line-btn:disabled { opacity: 0.6; cursor: not-allowed; }
.auto-line-btn:focus-visible { outline: 2px solid currentColor; outline-offset: 1px; }
/* Process with Triumph, beside Draft Invoice Email: the same size, outlined, so the draft stays
   the first action and this one reads as the other way to invoice the load. */
.triumph-btn {
  display: inline-flex; align-items: center; gap: 0.35rem;
  padding: 0.4rem 0.8rem; font-size: 0.78rem; font-weight: 700; font-family: inherit;
  border-radius: 6px; border: 1px solid #0f2847; background: #fff; color: #0f2847;
  white-space: nowrap; cursor: pointer; transition: all 0.15s;
}
.triumph-btn:hover:not(:disabled) { background: #f1f5f9; }
.triumph-btn:disabled { opacity: 0.75; cursor: progress; }
.triumph-btn:focus-visible { outline: 2px solid #38bdf8; outline-offset: 1px; }
/* The load's steps to Triumph, under its line: plain, with each step done marked. */
.triumph-steps { margin: 0.35rem 0 0; padding: 0 0.6rem; list-style: none; font-size: 0.72rem; line-height: 1.45; color: #64748b; }
.triumph-step { display: flex; gap: 0.4rem; }
.triumph-step--done { color: #166534; }
.triumph-step-mark { flex: 0 0 auto; width: 0.9rem; text-align: center; }
.inflight-reason { flex: 1 1 10rem; min-width: 0; font-size: 0.78rem; padding: 0.2rem 0.4rem; border: 1px solid #d1d5db; border-radius: 4px; background: #fff; color: #111827; }
.auto-result { margin-top: 0.35rem; font-size: 0.75rem; font-weight: 600; color: #166534; }
.auto-result--error { color: #991b1b; }
.inflight-result { margin-top: 0.35rem; font-size: 0.75rem; font-weight: 600; color: #166534; }
.inflight-result--error { color: #991b1b; }
.auto-settings { display: flex; flex-direction: column; gap: 0.4rem; }
.auto-settings-label { margin-top: 0.4rem; font-size: 0.75rem; font-weight: 700; color: #334155; }
.auto-settings-help { margin: 0; font-size: 0.75rem; color: #64748b; line-height: 1.4; }
.auto-settings-text {
  width: 100%; padding: 0.5rem 0.6rem; font-size: 0.8125rem; font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  border: 1px solid #e2e8f0; border-radius: 8px; color: #374151; background: #fff; resize: vertical;
}
.auto-settings-text:focus { outline: none; border-color: #38bdf8; box-shadow: 0 0 0 3px rgba(56,189,248,0.1); }
.auto-settings-problem, .auto-settings-error {
  margin: 0; padding: 0.5rem 0.7rem; border-radius: 6px; font-size: 0.78rem; font-weight: 600; line-height: 1.4;
  background: #fef2f2; color: #991b1b; border: 1px solid #fecaca;
}
.auto-settings-problem { background: #fffbeb; color: #92400e; border-color: #fde68a; }
.auto-settings-actions { display: flex; justify-content: flex-end; gap: 0.5rem; margin-top: 0.6rem; }
/* Two-line address: street on line 1, "City, ST ZIP" muted on line 2. */
.addr-cell { display: flex; flex-direction: column; min-width: 0; line-height: 1.25; }
.addr-street { font-weight: 500; }
.addr-csz { font-size: 0.92em; color: #64748b; }
/* Needs Review: why, and where to fix it (top of the load detail). */
.review-note {
  margin: 0 0 1rem;
  padding: 0.6rem 0.75rem;
  border: 1px solid #fde68a;
  border-radius: 6px;
  background: #fffbeb;
  color: #92400e;
  font-size: 0.8125rem;
  line-height: 1.4;
}
.review-note-link { color: #92400e; font-weight: 600; text-decoration: underline; }
.review-note-link:focus-visible { outline: 2px solid #f59e0b; outline-offset: 1px; border-radius: 2px; }
/* An unconfirmed rate-con pickup date, amber like the review note; the button
   wraps under the text on a phone. */
.pickup-review {
  display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem 0.75rem;
  margin: 0 0 1rem; padding: 0.6rem 0.75rem;
  border: 1px solid #fde68a; border-radius: 6px; background: #fffbeb;
  color: #92400e; font-size: 0.8125rem; line-height: 1.4;
}
.pickup-review > span { flex: 1 1 16rem; min-width: 0; }
.pickup-review-btn {
  padding: 0.35rem 0.7rem; font-size: 0.75rem; font-weight: 600; font-family: inherit;
  border: 1px solid #f59e0b; border-radius: 6px; background: #ffffff; color: #92400e;
  cursor: pointer; white-space: nowrap;
}
.pickup-review-btn:disabled { opacity: 0.6; cursor: not-allowed; }
.pickup-review-btn:focus-visible { outline: 2px solid #f59e0b; outline-offset: 1px; }
.pickup-review-error { margin: -0.5rem 0 1rem; color: #b91c1c; font-size: 0.8125rem; line-height: 1.4; }
/* Information only, so neutral: no button, no badge colour. */
.pickup-arrival {
  margin: 0 0 1rem; padding: 0.6rem 0.75rem;
  border: 1px solid #e5e7eb; border-radius: 6px; background: #f9fafb;
  color: #374151; font-size: 0.8125rem; line-height: 1.4;
}
/* Per-document delete. Muted until hover so it never competes with View, but a
   28px hit box so it stays tappable in the same dialog on a phone. */
.doc-del {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  flex-shrink: 0;
  padding: 0;
  border: none;
  background: transparent;
  border-radius: 6px;
  color: #cbd5e1;
  cursor: pointer;
  font-family: inherit;
  line-height: 1;
  transition: color 0.15s, background 0.15s;
}
.doc-del:hover:not(:disabled) { color: #dc2626; background: #fef2f2; }
.doc-del:focus-visible { outline: 2px solid #dc2626; outline-offset: 1px; }
.doc-del:disabled { cursor: progress; color: #94a3b8; }
.doc-del-spin {
  width: 13px;
  height: 13px;
  border: 2px solid #e2e8f0;
  border-top-color: #94a3b8;
  border-radius: 50%;
  animation: doc-del-spin 0.7s linear infinite;
}
@keyframes doc-del-spin { to { transform: rotate(360deg); } }

/* Driver / date filter controls. The search bar already wraps (flex-wrap on the
   parent), so these only need to stay tappable and go full-width once it does. */
/* Driver-history bar. Its own surface so it reads as one cluster of related
   controls rather than four more chips crowding the search row. */
.cl-bar {
  display: flex; align-items: flex-end; flex-wrap: wrap;
  gap: 0.75rem;
  padding: 0.75rem 0.9rem;
  margin-bottom: 0.75rem;
  background: #f8fafc;
  border: 1px solid #eef2f7;
  border-radius: 10px;
}
.cl-field { display: flex; flex-direction: column; gap: 0.3rem; }
.cl-label {
  font-size: 0.68rem; font-weight: 700; letter-spacing: 0.04em;
  text-transform: uppercase; color: #64748b; white-space: nowrap;
}
.cl-tz { font-weight: 500; text-transform: none; letter-spacing: 0; color: #94a3b8; }

/* One height for every control on the row, so nothing sits half a pixel proud. */
.cl-control {
  height: 2.25rem;
  font-size: 0.8125rem; font-family: inherit;
  background: #fff; border: 1px solid #e2e8f0;
  border-radius: 8px; color: #374151; outline: none;
  transition: border-color 0.15s, box-shadow 0.15s;
}
.cl-control:focus { border-color: #38bdf8; box-shadow: 0 0 0 3px rgba(56,189,248,0.1); }
.cl-driver { max-width: 200px; }
.cl-dates { display: flex; align-items: center; gap: 0.35rem; }
.cl-date { width: 140px; padding: 0 0.55rem; }
.cl-dash { color: #94a3b8; font-size: 0.8125rem; }

.cl-clear {
  height: 2.25rem; padding: 0 0.75rem;
  font-size: 0.75rem; font-weight: 600; font-family: inherit;
  color: #64748b; background: #fff;
  border: 1px solid #e2e8f0; border-radius: 8px;
  cursor: pointer; white-space: nowrap; transition: all 0.15s;
}
.cl-clear:hover { color: #0f172a; border-color: #cbd5e1; }

/* margin-left:auto is what separates action from filters — the download is the
   outcome of the row, not another input on it. */
.cl-actions { display: flex; align-items: center; gap: 0.6rem; margin-left: auto; }
.cl-count { font-size: 0.75rem; color: #64748b; white-space: nowrap; }
.cl-download {
  display: inline-flex; align-items: center; gap: 0.4rem;
  height: 2.25rem; padding: 0 0.9rem;
  font-size: 0.75rem; font-weight: 700; font-family: inherit;
  border-radius: 8px; white-space: nowrap;
  border: 1px solid #0f2847; background: #0f2847; color: #fff;
  cursor: pointer; transition: all 0.15s;
}
.cl-download:hover:not(:disabled) { background: #1b3a63; border-color: #1b3a63; }
.cl-download:disabled { background: #f1f5f9; border-color: #e2e8f0; color: #94a3b8; cursor: not-allowed; }
.cl-note { flex: 1 1 100%; margin: 0; font-size: 0.7rem; color: #94a3b8; line-height: 1.3; }

@media (max-width: 640px) {
  .cl-bar { gap: 0.6rem; }
  .cl-field { flex: 1 1 100%; }
  .cl-driver, .cl-dates { width: 100%; max-width: none; }
  .cl-date { flex: 1 1 0; width: auto; min-width: 0; }
  /* Full-width action on a phone; auto-margin would strand it mid-row. */
  .cl-actions { flex: 1 1 100%; margin-left: 0; justify-content: space-between; }
  .cl-download { flex: 1 1 auto; justify-content: center; }
  .cl-auto { flex: 1 1 100%; }
}
</style>
