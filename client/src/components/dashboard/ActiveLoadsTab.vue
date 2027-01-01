<template>
  <div>
    <div class="dash-search-bar" style="display:flex;align-items:center;justify-content:space-between;gap:1rem;flex-wrap:wrap;">
      <div style="display:flex;align-items:center;gap:0.5rem;flex-wrap:wrap;">
        <Input v-model="searchQuery" type="text" :placeholder="isMobile ? SEARCH_PLACEHOLDER_PHONE : SEARCH_PLACEHOLDER" class="max-w-[320px]" />
        <!-- Stays while it is on, even at (0), so a refresh that leaves no load
             to review can't hide the filter with every load behind it. -->
        <button
          v-if="needsReviewCount > 0 || needsReviewOnly"
          type="button"
          :style="reviewToggleStyle"
          :aria-pressed="needsReviewOnly"
          :title="needsReviewOnly ? 'Showing only loads that need review' : REVIEW_FILTER_TITLE"
          @click="needsReviewOnly = !needsReviewOnly"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:0.35rem;"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
          Needs Review ({{ needsReviewCount }})
        </button>
        <DeletedLoadsLink v-if="auth.isSuperAdmin" />
        <CancelledLoadsLink v-if="auth.isSuperAdmin" />
      </div>
      <PaginationBar :page="page" :page-size="pageSize" :total="filteredJobs.length" :total-pages="totalPages" :sizes="sizes" @go="goTo" @size="setSize" style="margin:0;padding:0;border:none;" />
    </div>

    <div class="overflow-x-auto">
      <EmptyState v-if="filteredJobs.length === 0">{{ emptyMessage }}</EmptyState>
      <!-- Mobile: card per active load. Tap the card body → detail modal
           (which carries the full status history, Cancel, Delete, and map).
           Inline Status + Driver selects stay because they're the two
           actions a dispatcher does dozens of times a day from the list. -->
      <div v-else-if="isMobile" class="mobile-load-list">
        <div v-for="job in paginatedItems" :key="job._rowIndex" class="mobile-load-card" @click="openDetail(job)">
          <div class="mobile-load-head">
            <div class="mobile-load-id">
              <span v-if="needsReview(job)" :style="reviewBadgeStyle" :title="reviewReasonText(job)">⚠ {{ reviewBadgeText(job) }}</span>
              {{ cellValue(job, loadIdCol) || loadIdShown(job, loadIdCol) || '—' }}
              <span v-if="refVia(job)" class="ref-chip">{{ refChipText(refVia(job)) }}</span>
            </div>
            <StatusBadge v-if="getCurrentStatus(job)" :status="getCurrentStatus(job)" />
          </div>
          <div class="mobile-load-route">
            <div class="mobile-load-row"><span class="mobile-load-label">Pickup</span>
              <span class="addr-stack">
                <span class="addr-street">{{ job._pickupStreet || job._pickupLocation || '—' }}</span>
                <span v-if="job._pickupStreet && job._pickupLocation" class="addr-csz">{{ job._pickupLocation }}</span>
              </span>
            </div>
            <div class="mobile-load-row"><span class="mobile-load-label">Drop-off</span>
              <span class="addr-stack">
                <span class="addr-street">{{ job._dropStreet || job._dropLocation || '—' }}</span>
                <span v-if="job._dropStreet && job._dropLocation" class="addr-csz">{{ job._dropLocation }}</span>
              </span>
            </div>
            <div class="mobile-load-row"><span class="mobile-load-label">Driver</span><span>{{ getCurrentDriver(job) || '—' }}</span></div>
          </div>
          <div class="mobile-load-actions" @click.stop>
            <div class="mobile-load-action">
              <span class="mobile-load-action-label">Status</span>
              <div class="mobile-load-action-row">
                <select v-model="statusSelections[job._rowIndex]" class="dash-select dash-select-sm mobile-load-select">
                  <option value="">Pick status</option>
                  <option v-for="s in statusOptions" :key="s" :value="s">{{ s }}</option>
                </select>
                <Button v-if="statusSelections[job._rowIndex]" size="sm" @click="confirmStatusUpdate(job)">Go</Button>
              </div>
            </div>
            <div class="mobile-load-action">
              <span class="mobile-load-action-label">Driver</span>
              <div class="mobile-load-action-row">
                <select v-model="reassignSelections[job._rowIndex]" class="dash-select dash-select-sm mobile-load-select">
                  <option value="">Pick driver</option>
                  <option v-for="d in reassignDrivers" :key="d" :value="d">{{ d }}{{ isBusy(d) ? ' — On Load' : '' }}{{ offSuffix(d) }}</option>
                </select>
                <Button v-if="reassignSelections[job._rowIndex]" size="sm" @click="confirmReassign(job)">Go</Button>
              </div>
            </div>
          </div>
        </div>
      </div>
      <!-- Desktop: existing table unchanged -->
      <Table v-else>
        <TableHeader>
          <TableRow>
            <TableHead v-for="col in displayCols" :key="col">{{ col }}</TableHead>
            <TableHead style="min-width:300px;">Actions</TableHead>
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
              </template>
              <template v-else>{{ cellValue(job, col) }}</template>
            </TableCell>
            <TableCell @click.stop>
              <div style="display:flex;align-items:center;gap:0.5rem;flex-wrap:nowrap;width:100%;">
                <div style="display:flex;flex-direction:column;gap:2px;flex:1;min-width:0;">
                  <span style="font-size:0.6rem;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#9ca3af;padding-left:2px;">Status</span>
                  <div style="display:flex;align-items:center;gap:0.25rem;">
                    <select v-model="statusSelections[job._rowIndex]" class="dash-select dash-select-sm" style="flex:1;min-width:0;">
                      <option value="">{{ getCurrentStatus(job) || 'Pick status' }}</option>
                      <option v-for="s in statusOptions" :key="s" :value="s">{{ s }}</option>
                    </select>
                    <Button v-if="statusSelections[job._rowIndex]" size="sm" @click="confirmStatusUpdate(job)">Go</Button>
                  </div>
                </div>
                <div style="display:flex;flex-direction:column;gap:2px;flex:1;min-width:0;">
                  <span style="font-size:0.6rem;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#9ca3af;padding-left:2px;">Driver</span>
                  <div style="display:flex;align-items:center;gap:0.25rem;">
                    <select v-model="reassignSelections[job._rowIndex]" class="dash-select dash-select-sm" style="flex:1;min-width:0;">
                      <option value="">{{ getCurrentDriver(job) || 'Pick driver' }}</option>
                      <option v-for="d in reassignDrivers" :key="d" :value="d">{{ d }}{{ isBusy(d) ? ' — On Load' : '' }}{{ offSuffix(d) }}</option>
                    </select>
                    <Button v-if="reassignSelections[job._rowIndex]" size="sm" @click="confirmReassign(job)">Go</Button>
                  </div>
                </div>
                <Button v-if="auth.isSuperAdmin" variant="destructive" size="sm" style="flex-shrink:0;margin-top:14px;" title="Cancel assignment" @click="confirmCancel(job)">&#10005;</Button>
              </div>
            </TableCell>
          </TableRow>
        </TableBody>
      </Table>
    </div>
    <Dialog :open="!!selectedJob" @update:open="v => { if (!v) closeDetail() }">
      <DialogContent class="max-w-[700px] max-h-[88vh] flex flex-col overflow-hidden" style="padding:0;">
        <DialogHeader class="border-b border-gray-100 bg-muted/50" style="padding:1.25rem 1.5rem;">
          <div class="detail-head" style="display:flex;align-items:center;justify-content:space-between;gap:0.75rem;">
            <div class="detail-title" style="display:flex;align-items:center;gap:0.5rem;flex-wrap:wrap;">
              <DialogTitle>{{ loadIdShownValue || 'Load Details' }}</DialogTitle>
              <span v-if="selectedJob && needsReview(selectedJob)" :style="reviewBadgeStyle" :title="reviewReasonText(selectedJob)">⚠ {{ reviewBadgeText(selectedJob) }}</span>
            </div>
            <div class="detail-actions" style="display:flex;gap:0.5rem;align-items:center;">
              <!-- The public tracking page is keyed on the Load ID itself, so a
                   load whose ID this user is served withheld has no link to copy
                   (decision 7, the Dispatcher Load ID plan). -->
              <span v-if="selectedLoadIdWithheld" style="font-size:0.75rem;color:#6b7280;">Ask a Super Admin for this link</span>
              <button
                v-else-if="loadIdValue"
                type="button"
                :style="copyBtnStyle"
                :title="'Share tracking link with the customer'"
                @click="copyTrackingLink"
              >
                <svg v-if="!linkCopied" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:0.35rem;"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
                <svg v-else width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="margin-right:0.35rem;"><path d="M20 6 9 17l-5-5"/></svg>
                {{ linkCopied ? 'Link copied' : 'Copy tracking link' }}
              </button>
              <button
                v-if="loadRefValue && (auth.isSuperAdmin || auth.user?.role === 'Dispatcher')"
                type="button"
                :style="overrideBtnStyle"
                title="Override load status (e.g. revert from Delivered) — requires a reason and is logged."
                @click="openOverride"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:0.35rem;"><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/></svg>
                Override
              </button>
              <button
                v-if="loadRefValue && (auth.isSuperAdmin || auth.user?.role === 'Dispatcher')"
                type="button"
                :style="editBtnStyle"
                title="Manually edit load fields the dispatch workflow couldn't extract"
                @click="openEdit"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:0.35rem;"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>
                Edit
              </button>
              <button
                v-if="loadIdValue && auth.isSuperAdmin"
                type="button"
                :style="deleteBtnStyle"
                :disabled="deleting"
                title="Remove this load from every list and KPI (soft delete, recoverable)"
                @click="showDeleteConfirm = true"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:0.35rem;"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>
                {{ deleting ? 'Deleting...' : 'Delete' }}
              </button>
            </div>
          </div>
          <!-- Factored loads (Triumph): Super Admin only, in lib/factoringStatus.js's words. -->
          <FactoringControls v-if="auth.isSuperAdmin" :job="selectedJob" :load-id="loadRefValue" @changed="onFactoringChanged" />
          <DialogDescription class="sr-only">Details for load {{ loadIdShownValue }}</DialogDescription>
        </DialogHeader>
        <div style="padding:1.25rem;overflow-y:auto;flex:1;">
          <TrackLinkRevoke v-if="loadRefValue && !selectedLoadIdWithheld" :load-id="loadRefValue" />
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
                   the server's 409 guard explaining the load would stop being
                   invoiceable, and that needs to stay on screen to be read. -->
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
              <!-- Filename over a muted upload time — same row shape the driver's
                   DocumentList uses, so a POD reads the same on both sides.
                   Dispatchers need "when did this land" to chase a missing POD. -->
              <div v-else style="display:flex;flex-direction:column;gap:0.5rem;">
                <div v-for="doc in loadDocs" :key="doc.id" class="flex items-center justify-between" style="padding:0.25rem 0;">
                  <div class="flex items-center gap-2" style="min-width:0;flex:1;">
                    <span style="font-size:0.75rem;font-weight:600;padding:2px 8px;border-radius:4px;background:#f0f9ff;color:#0284c7;flex-shrink:0;">{{ doc.type }}</span>
                    <div style="display:flex;flex-direction:column;min-width:0;">
                      <!-- Phone-camera uploads produce long underscore-joined names,
                           which don't word-break and would shove View off the row. -->
                      <span :title="doc.file_name" style="font-size:0.875rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">{{ doc.file_name }}</span>
                      <span style="font-size:0.7rem;color:#94a3b8;">Uploaded {{ fmtUploaded(doc.uploaded_at) }}</span>
                    </div>
                  </div>
                  <div style="display:flex;align-items:center;gap:0.5rem;flex-shrink:0;">
                    <a v-if="doc.drive_url" :href="doc.drive_url" target="_blank" style="font-size:0.75rem;color:#38bdf8;">View</a>
                    <!-- Super Admin only, matching Completed loads and the server's
                         own DELETE /api/documents/:id role gate. A dispatcher can
                         still attach a POD; removing one is deliberately narrower. -->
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
                      <template v-else>&times;</template>
                    </button>
                  </div>
                </div>
              </div>
            </div>
            <!-- Admin upload: dispatcher / Super Admin can attach a doc on the
                 driver's behalf (e.g. POD they emailed in). Reuses the same
                 component the driver uses on /driver. -->
            <div v-if="loadRefValue" style="margin-top:0.75rem;">
              <DocumentUpload
                :load-id="loadRefValue"
                :load-label="loadIdShownValue"
                :driver-name="selectedJobDriverName"
                :row-index="selectedJob?._rowIndex || 0"
                @uploaded="refreshDocs"
              />
            </div>
          </div>
          <div v-if="auth.isSuperAdmin && isSelectedLoadCompleted" style="margin-bottom:1rem;">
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
            <div class="dash-section-title" style="display:flex;align-items:center;gap:0.5rem;">
              <span>Route Map</span>
              <span
                v-if="mapDriverPosition && ['routemate','linxup','eld'].includes(mapDriverPosition.source)"
                style="font-size:0.6rem;font-weight:700;letter-spacing:0.05em;padding:1px 6px;border-radius:4px;background:#dcfce7;color:#166534;border:1px solid #bbf7d0;"
                :title="`Live position from the truck's ELD/GPS device${mapDriverPosition.lastPingAge != null ? ' — ' + formatPingAge(mapDriverPosition.lastPingAge) + ' ago' : ''}`"
              >ELD</span>
              <span
                v-else-if="mapDriverPosition && mapDriverPosition.source === 'phone'"
                style="font-size:0.6rem;font-weight:700;letter-spacing:0.05em;padding:1px 6px;border-radius:4px;background:#f3f4f6;color:#4b5563;border:1px solid #e5e7eb;"
                :title="`Live position from the driver's phone${mapDriverPosition.lastPingAge != null ? ' — ' + formatPingAge(mapDriverPosition.lastPingAge) + ' ago' : ''}`"
              >Phone</span>
            </div>
            <!-- ONE map: live (truck → next stop, ETA, miles left) while the
                 truck has a position, otherwise the planned pickup → drop-off
                 lane that LoadHaulSection reads from /haul. -->
            <DriverRouteMap :load="selectedJob" :headers="mapHeaders" :driver-position="mapDriverPosition" :fix-at="mapDriverPosition ? mapDriverPosition.fixAt : null" :planned-lane="plannedLane" dispatch-mode show-arrival />
            <LoadHaulSection :load-id="loadRefValue" :open="!!selectedJob" :load-in-progress="!isSelectedLoadCompleted" @lane="onPlannedLane" />
          </div>
          <DriverInstructionsSection :load-id="loadRefValue" :open="!!selectedJob" @changed="onInstructionsChanged" />
          <RateConStopDetailsSection :load-id="loadRefValue" :open="!!selectedJob" />
          <ChrSendBadge v-if="auth.isSuperAdmin" :load-id="loadIdValue" :open="!!selectedJob" />
          <RateConPdfSection v-if="auth.isSuperAdmin" :load-id="loadIdValue" :open="!!selectedJob" />
        </div>
      </DialogContent>
    </Dialog>

    <!-- Override Status modal — Super Admin + Dispatcher. Bypasses POD gate;
         requires a written reason and is logged to audit_trail. -->
    <Dialog :open="showOverride" @update:open="v => { if (!v) closeOverride() }">
      <DialogContent class="max-w-[460px]" style="padding:0;">
        <DialogHeader style="padding:1rem 1.25rem;border-bottom:1px solid #f3f4f6;">
          <DialogTitle>Override Status — {{ loadIdShownValue }}</DialogTitle>
          <DialogDescription class="sr-only">Force a load to a different status, bypassing the POD requirement. Reason required.</DialogDescription>
        </DialogHeader>
        <div style="padding:1.25rem;display:flex;flex-direction:column;gap:0.85rem;">
          <div>
            <label style="font-size:0.7rem;font-weight:700;text-transform:uppercase;color:#6b7280;letter-spacing:0.04em;">New Status</label>
            <select v-model="overrideStatus" style="width:100%;margin-top:0.3rem;padding:0.5rem 0.65rem;border:1px solid #d1d5db;border-radius:6px;font-family:inherit;font-size:0.875rem;">
              <option v-for="s in statusOptions" :key="s" :value="s">{{ s }}</option>
            </select>
          </div>
          <div>
            <label style="font-size:0.7rem;font-weight:700;text-transform:uppercase;color:#6b7280;letter-spacing:0.04em;">Reason <span style="color:#dc2626;">*</span></label>
            <textarea
              v-model="overrideReason"
              rows="3"
              placeholder="e.g. Driver tagged the wrong load. Real one was LD-1234."
              style="width:100%;margin-top:0.3rem;padding:0.5rem 0.65rem;border:1px solid #d1d5db;border-radius:6px;font-family:inherit;font-size:0.875rem;resize:vertical;"
            />
            <div style="font-size:0.7rem;color:#9ca3af;margin-top:0.25rem;">Min 5 characters. Logged to audit trail.</div>
          </div>
          <div v-if="overrideError" style="padding:0.5rem 0.75rem;background:#fef2f2;color:#991b1b;border-radius:6px;font-size:0.8rem;">{{ overrideError }}</div>
          <div style="display:flex;gap:0.5rem;justify-content:flex-end;">
            <button
              type="button"
              :disabled="overriding"
              style="padding:0.5rem 0.9rem;border:1px solid #d1d5db;background:#fff;color:#374151;border-radius:6px;font-family:inherit;font-size:0.85rem;font-weight:600;cursor:pointer;"
              @click="closeOverride"
            >Cancel</button>
            <button
              type="button"
              :disabled="overriding || overrideReason.trim().length < 5 || !overrideStatus"
              style="padding:0.5rem 0.9rem;border:none;background:#f59e0b;color:#fff;border-radius:6px;font-family:inherit;font-size:0.85rem;font-weight:600;cursor:pointer;"
              @click="submitOverride"
            >{{ overriding ? 'Overriding...' : 'Confirm Override' }}</button>
          </div>
        </div>
      </DialogContent>
    </Dialog>

    <!-- Edit Load modal — Super Admin + Dispatcher. Manually fill columns the
         n8n dispatch workflow couldn't extract (Bison-style emails, etc.). -->
    <Dialog :open="showEdit" @update:open="v => { if (!v) closeEdit() }">
      <DialogContent class="max-w-[640px] max-h-[85vh] flex flex-col overflow-hidden" style="padding:0;">
        <DialogHeader style="padding:1rem 1.25rem;border-bottom:1px solid #f3f4f6;">
          <DialogTitle>Edit Load — {{ loadIdShownValue }}</DialogTitle>
          <DialogDescription class="sr-only">Update load details that the dispatch workflow couldn't extract from the rate-con PDF. Driver, Truck, and Status are managed separately.</DialogDescription>
        </DialogHeader>
        <div style="padding:1.25rem;display:flex;flex-direction:column;gap:0.85rem;overflow-y:auto;flex:1;">
          <div v-for="col in editableHeaders" :key="col">
            <label :for="fieldId(col)" style="font-size:0.7rem;font-weight:700;text-transform:uppercase;color:#6b7280;letter-spacing:0.04em;">{{ col }}</label>
            <!-- Broker contact columns the API withholds from this role: shown so the
                 field list stays recognisable, disabled so it cannot look editable. -->
            <input
              v-if="withheldCols.has(col)"
              :id="fieldId(col)"
              :data-withheld="col"
              type="text"
              disabled
              readonly
              value=""
              placeholder="Hidden for your role"
              :aria-describedby="fieldId(col) + '-hint'"
              style="width:100%;margin-top:0.3rem;padding:0.5rem 0.65rem;border:1px solid #e5e7eb;border-radius:6px;font-family:inherit;font-size:0.875rem;background:#f9fafb;color:#9ca3af;cursor:not-allowed;"
            />
            <p
              v-if="withheldCols.has(col)"
              :id="fieldId(col) + '-hint'"
              style="margin:0.25rem 0 0;font-size:0.7rem;color:#9ca3af;"
            >Only a Super Admin can view or change this.</p>
            <!-- A cell the API served with broker contact details withheld
                 (`_withheldCells`): shown as served, read-only, since the
                 server refuses a save that changes it. -->
            <template v-else-if="contactCells.has(col)">
              <textarea
                v-if="MULTILINE_COLS.has(col)"
                :id="fieldId(col)"
                :data-contact-withheld="col"
                :value="selectedJob[col] || ''"
                rows="3"
                readonly
                :aria-describedby="fieldId(col) + '-hint'"
                style="width:100%;margin-top:0.3rem;padding:0.5rem 0.65rem;border:1px solid #e5e7eb;border-radius:6px;font-family:inherit;font-size:0.875rem;background:#f9fafb;color:#6b7280;cursor:not-allowed;resize:none;"
              />
              <input
                v-else
                :id="fieldId(col)"
                :data-contact-withheld="col"
                :value="selectedJob[col] || ''"
                type="text"
                readonly
                :aria-describedby="fieldId(col) + '-hint'"
                style="width:100%;margin-top:0.3rem;padding:0.5rem 0.65rem;border:1px solid #e5e7eb;border-radius:6px;font-family:inherit;font-size:0.875rem;background:#f9fafb;color:#6b7280;cursor:not-allowed;"
              />
              <p :id="fieldId(col) + '-hint'" style="margin:0.25rem 0 0;font-size:0.7rem;color:#9ca3af;">{{ CONTACT_CELL_HINT }}</p>
            </template>
            <textarea
              v-else-if="MULTILINE_COLS.has(col)"
              :id="fieldId(col)"
              v-model="editForm[col]"
              rows="3"
              style="width:100%;margin-top:0.3rem;padding:0.5rem 0.65rem;border:1px solid #d1d5db;border-radius:6px;font-family:inherit;font-size:0.875rem;resize:vertical;"
            />
            <input
              v-else
              :id="fieldId(col)"
              v-model="editForm[col]"
              type="text"
              style="width:100%;margin-top:0.3rem;padding:0.5rem 0.65rem;border:1px solid #d1d5db;border-radius:6px;font-family:inherit;font-size:0.875rem;"
            />
          </div>
          <div v-if="editError" style="padding:0.5rem 0.75rem;background:#fef2f2;color:#991b1b;border-radius:6px;font-size:0.8rem;">{{ editError }}</div>
          <div style="display:flex;gap:0.5rem;justify-content:flex-end;">
            <button
              type="button"
              :disabled="saving"
              style="padding:0.5rem 0.9rem;border:1px solid #d1d5db;background:#fff;color:#374151;border-radius:6px;font-family:inherit;font-size:0.85rem;font-weight:600;cursor:pointer;"
              @click="closeEdit"
            >Cancel</button>
            <button
              type="button"
              :disabled="saving"
              style="padding:0.5rem 0.9rem;border:none;background:#1d4ed8;color:#fff;border-radius:6px;font-family:inherit;font-size:0.85rem;font-weight:600;cursor:pointer;"
              @click="submitEdit"
            >{{ saving ? 'Saving...' : 'Save changes' }}</button>
          </div>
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

    <!-- Delete confirm — soft delete, reversible in SQL but not from the UI -->
    <ConfirmModal
      :open="showDeleteConfirm"
      title="Delete this load?"
      :message="`Removes ${loadIdValue || 'this load'} from every list and KPI (revenue, financials, investor dashboards). The sheet row stays for external audit; a Super Admin can restore the load via SQL if needed.\n\nIf the load's month is already closed, it can't be removed: closed months stay as recorded.`"
      confirm-text="Delete"
      :danger="true"
      :confirm-disabled="deleting"
      @confirm="runDelete"
      @cancel="closeDeleteConfirm"
    >
      <!-- The server's own words, in place. A period refusal names the month and
           the remedy; a toast that scrolls away (or, as before, a swallowed
           error and a dialog that just sits there) loses both. -->
      <p v-if="deleteError" class="delete-error" role="alert">{{ deleteError }}</p>
    </ConfirmModal>

    <!-- Queue confirm — appears when reassigning onto a driver who's already on
         a load. Queues behind their active work instead of replacing it.
         Mirrors JobBoardTab's queue-confirm. -->
    <ConfirmModal
      :open="!!pendingReassign"
      title="Queue this load?"
      :message="pendingReassignMessage"
      confirm-text="Queue Load"
      @confirm="confirmQueueReassign"
      @cancel="pendingReassign = null"
    />

    <!-- Cancel confirm — names the load, driver, route and payment so the wrong
         row is obvious, and requires a reason (stored in the status history). -->
    <ConfirmModal
      :open="!!pendingCancel"
      title="Cancel this load?"
      :message="cancelMessage"
      confirm-text="Cancel Load"
      cancel-text="Keep Load"
      :danger="true"
      :confirm-disabled="cancelReason.trim().length < 3"
      @confirm="runCancel"
      @cancel="pendingCancel = null"
    >
      <label class="cancel-reason-label">
        Reason <span class="cancel-reason-req">(required)</span>
        <input
          v-model="cancelReason"
          type="text"
          maxlength="200"
          class="cancel-reason-input"
          placeholder="e.g. broker called it off"
        />
      </label>
    </ConfirmModal>
  </div>
</template>

<script setup>
import { computed, ref, reactive, watch, nextTick } from 'vue'
import { useLoadboardPaging } from '../../composables/useLoadboardPaging'
import { ACTIVE_LOADS_PAGE_SIZE } from '../../lib/loadboardPaging'
import { useApi } from '../../composables/useApi'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '@/components/ui/table'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog'
import StatusBadge from '../shared/StatusBadge.vue'
import StatusTimeline from '../shared/StatusTimeline.vue'
import StarRating from '../shared/StarRating.vue'
import EmptyState from '../shared/EmptyState.vue'
import PaginationBar from '../shared/PaginationBar.vue'
import DriverRouteMap from '../driver/DriverRouteMap.vue'
import LoadHaulSection from './LoadHaulSection.vue'
import DriverInstructionsSection from './DriverInstructionsSection.vue'
import RateConStopDetailsSection from './RateConStopDetailsSection.vue'
import FactoringControls from './FactoringControls.vue'
import { freshInstructionCodes } from '../../lib/driverInstructionsView'
import RateConPdfSection from './RateConPdfSection.vue'
import ChrSendBadge from '../integrations/ChrSendBadge.vue'
import DeletedLoadsLink from './DeletedLoadsLink.vue'
import CancelledLoadsLink from './CancelledLoadsLink.vue'
import TrackLinkRevoke from './TrackLinkRevoke.vue'
import { newTrackLink } from '../../lib/loadTrackLink'
import DocumentUpload from '../driver/DocumentUpload.vue'
import { needsReview, countNeedsReview, reviewBadgeText, reviewReasonText, REVIEW_FILTER_TITLE, pickupReview, pickupReviewText, canMarkPickupConfirmed, pickupConfirmTitle, pickupConfirmLabel, runPickupConfirm, pickupConfirmedToast, pickupConfirmErrorText, pickupChanged, withoutPickupReview, freshReview, freshPane } from '../../lib/loadReview'
import { pickupArrivalLine } from '../../lib/pickupArrival'
import { searchLoads, refChipText, SEARCH_PLACEHOLDER, SEARCH_PLACEHOLDER_PHONE } from '../../lib/loadSearch'
import { completedEmptyText } from '../../lib/completedLoadsFilters'
import { parseJsonCell, detailValue } from '../../lib/loadDetail'
import { contactReadOnlyCells, CONTACT_CELL_HINT } from '../../lib/brokerContactView'
import { loadRef, loadIdShown, loadIdWithheld, loadMatches } from '../../lib/loadRef'
import { normDriver } from '../../lib/driverName'
import { fmtTimestamp } from '../../utils/datetime'

import { useAuthStore } from '../../stores/auth'
import { useDashboardStore } from '../../stores/dashboard'
import { useViewport } from '../../composables/useViewport'
import { useToast } from '../../composables/useToast'
import { useOffDutyConfirm } from '../../composables/useOffDutyConfirm'
import { offDutySuffix, sortDriversForAssign } from '../../lib/availabilityText'
import ConfirmModal from '../shared/ConfirmModal.vue'
const api = useApi()
const { show: toast } = useToast()
const { withOffDutyConfirm } = useOffDutyConfirm()
const auth = useAuthStore()
const dashStore = useDashboardStore()
const { isMobile } = useViewport()
// offUntil: drivers recorded off today -> last day off (R11); null when the
// server sent none, and then nothing about time off shows.
const props = defineProps({ jobs: { type: Array, required: true }, headers: { type: Array, required: true }, drivers: { type: Array, default: () => [] }, busyDrivers: { type: Array, default: () => [] }, offUntil: { type: Object, default: null }, active: { type: Boolean, default: true }, focusLoadId: { type: String, default: '' } })
// The reassign dropdown: a driver off today reads '— Off until Oct 20' and
// sorts last, never hidden.
const reassignDrivers = computed(() => sortDriversForAssign(props.drivers, props.offUntil))
function offSuffix(d) { return offDutySuffix(props.offUntil ? props.offUntil[d] : null) }
watch(() => props.active, v => { if (!v) { selectedJob.value = null; selectedDriverPosition.value = null } })
const emit = defineEmits(['reassign', 'cancel', 'status-update', 'deleted', 'focus-consumed'])
const searchQuery = ref('')
const needsReviewOnly = ref(false)
const loadIdCol = computed(() => props.headers.find(h => /load.?id|job.?id/i.test(h)) || '')
const needsReviewCount = computed(() => countNeedsReview(props.jobs))
// Load ID, or a reference number GET /api/dashboard attached as _refs
// (lib/loadSearch.js); refVia() names the reference a row was found by.
const searchResult = computed(() => {
  let pool = props.jobs
  if (needsReviewOnly.value) pool = pool.filter(needsReview)
  return searchLoads(pool, searchQuery.value, loadIdCol.value)
})
const filteredJobs = computed(() => searchResult.value.rows)
function refVia(job) { return searchResult.value.via.get(job) || null }
// The empty list names what is on. The count is over every active load,
// searched or not, so with a search typed the line names the search as well.
const emptyMessage = computed(() => {
  if (searchQuery.value.trim()) return completedEmptyText({ review: needsReviewOnly.value, search: true })
  return needsReviewOnly.value ? 'No loads currently need review — every active load has a complete rate-con.' : 'No active loads right now.'
})
// Every active load on one page; paging only above 50, with no size choice
// (lib/loadboardPaging.js). The search covers every row; a new one starts at page 1.
const { page, pageSize, totalPages, paginatedItems, goTo, setSize, sizes } = useLoadboardPaging(filteredJobs, { fixedSize: ACTIVE_LOADS_PAGE_SIZE, resetOn: [searchQuery, needsReviewOnly] })
const statusOptions = ['Dispatched', 'Heading to Shipper', 'At Shipper', 'Loading', 'In Transit', 'At Receiver', 'Delivered']
// Columns the dispatcher can manually fix when n8n's extraction is incomplete.
// Excludes Driver/Truck/Owner ID/Job Status/* — those are managed by the
// dispatch reassign flow and the status-override modal in this same file.
const EDITABLE_COLS = [
  'Contract ID',
  'Details',
  'Trailer Number',
  'Pickup Info',
  'Pickup Appointment',
  'Pickup Address',
  'Drop-off Info',
  'Drop-off Appointment',
  'Drop-off Address',
  'Payment',
  'Broker Contact Name',
  'Phone Number',
  'Email',
]
const MULTILINE_COLS = new Set(['Details', 'Pickup Info', 'Drop-off Info', 'Pickup Address', 'Drop-off Address'])
// ⚠️ MIRROR OF server.js BROKER_WITHHELD_RE — keep the two in step.
// /api/dashboard (and GET /api/load/:loadId) serve these columns blank to every
// non-Super-Admin, and PUT /api/data/:rowIndex writes each of them back exactly as
// stored for those callers, whatever the request sent, so a redacted copy can never
// overwrite the real record. That restore is correct, but it left the
// dispatcher with inputs that render permanently blank, accept typing, "save", and
// silently round-trip to the stored value — a form that looks broken. They are shown
// read-only instead, so the UI states plainly what the API already enforces.
// Matched as a regex, not a fixed name list, for the same reason the server derives
// its set: a hardcoded copy is how the reader and writer came to disagree about
// "Email" in the first place.
const BROKER_WITHHELD_RE = /broker|phone|e-?mail|contact|\bfax\b|mobile|\bcell\b/i
const selectedJob = ref(null); const selectedDriverPosition = ref(null); const reassignSelections = reactive({}); const statusSelections = reactive({}); const loadDocs = ref([]); const loadingDocs = ref(false); const loadRating = ref(0); const linkCopied = ref(false)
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
  try { await dashStore.refresh() } catch { /* the socket refresh will catch up */ }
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
const showDeleteConfirm = ref(false)
const deleteError = ref('')
const deleting = ref(false)
const showOverride = ref(false)
const overriding = ref(false)
const overrideStatus = ref('')
const overrideReason = ref('')
const overrideError = ref('')
const showEdit = ref(false)
const saving = ref(false)
const editForm = reactive({})
// The row as the Edit modal opened it, by column. submitEdit() sends it as
// `baseline`, in the order of `values`, and PUT /api/data/:rowIndex then writes
// only the cells the user edited: this view can be ~60 s old (the Job Tracking
// cache), and a cell that changed on the sheet since it loaded (another user,
// n8n, or a formula's shown value) would otherwise be written back stale.
let editBaseline = {}
const editError = ref('')
// EDITABLE_COLS uses canonical names; the sheet sometimes pads columns
// with whitespace ("  Payment  "), so compare trimmed lowercase.
const editableHeaders = computed(() => {
  const want = new Set(EDITABLE_COLS.map(c => c.toLowerCase().trim()))
  return props.headers.filter(h => want.has((h || '').toLowerCase().trim()))
})
// Withheld from this user, so shown but not editable. Empty for a Super Admin,
// who is served the real values and keeps full edit rights.
const withheldCols = computed(() => {
  if (auth.isSuperAdmin) return new Set()
  return new Set(editableHeaders.value.filter(h => BROKER_WITHHELD_RE.test(String(h || ''))))
})
// Cells of the open row the API served with broker contact details withheld
// (its `_withheldCells`): shown as served and read-only. The server writes them
// back as stored when sent as served and refuses any other value
// (409 CONTACT_CELL_READ_ONLY). Empty for a Super Admin.
const contactCells = computed(() => new Set(
  contactReadOnlyCells(selectedJob.value, editableHeaders.value, auth.isSuperAdmin).filter(h => !withheldCols.value.has(h)),
))
// Header names carry spaces ("Broker Contact Name") and the Payment column is
// literally "  Payment  ", but an HTML id may not contain whitespace — so a raw
// name would silently break the label's `for` and the hint's aria-describedby.
const fieldId = (col) => 'edit-' + String(col || '').trim().replace(/[^a-zA-Z0-9]+/g, '-').toLowerCase()
let linkCopiedTimer = null
const copyBtnStyle = computed(() => ({
  display: 'inline-flex', alignItems: 'center', whiteSpace: 'nowrap',
  padding: '0.4rem 0.75rem', fontSize: '0.75rem', fontWeight: '600',
  borderRadius: '6px', cursor: 'pointer', fontFamily: 'inherit',
  border: '1px solid ' + (linkCopied.value ? '#16a34a' : '#d1d5db'),
  background: linkCopied.value ? '#dcfce7' : '#ffffff',
  color: linkCopied.value ? '#166534' : '#374151',
  transition: 'all 0.15s',
}))
const overrideBtnStyle = computed(() => ({
  display: 'inline-flex', alignItems: 'center', whiteSpace: 'nowrap',
  padding: '0.4rem 0.75rem', fontSize: '0.75rem', fontWeight: '600',
  borderRadius: '6px', cursor: 'pointer', fontFamily: 'inherit',
  border: '1px solid #fde68a',
  background: '#fffbeb',
  color: '#92400e',
  transition: 'all 0.15s',
}))
const editBtnStyle = computed(() => ({
  display: 'inline-flex', alignItems: 'center', whiteSpace: 'nowrap',
  padding: '0.4rem 0.75rem', fontSize: '0.75rem', fontWeight: '600',
  borderRadius: '6px', cursor: 'pointer', fontFamily: 'inherit',
  border: '1px solid #bfdbfe',
  background: '#eff6ff',
  color: '#1d4ed8',
  transition: 'all 0.15s',
}))
// Filter toggle: amber when active, neutral outline when inactive.
const reviewToggleStyle = computed(() => ({
  display: 'inline-flex', alignItems: 'center', whiteSpace: 'nowrap',
  padding: '0.4rem 0.75rem', fontSize: '0.75rem', fontWeight: '600',
  borderRadius: '6px', cursor: 'pointer', fontFamily: 'inherit',
  border: '1px solid ' + (needsReviewOnly.value ? '#f59e0b' : '#d1d5db'),
  background: needsReviewOnly.value ? '#fef3c7' : '#ffffff',
  color: needsReviewOnly.value ? '#92400e' : '#374151',
  transition: 'all 0.15s',
}))
// Row-level "needs review" badge — small amber pill.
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
const deleteBtnStyle = computed(() => ({
  display: 'inline-flex', alignItems: 'center', whiteSpace: 'nowrap',
  padding: '0.4rem 0.75rem', fontSize: '0.75rem', fontWeight: '600',
  borderRadius: '6px', cursor: deleting.value ? 'not-allowed' : 'pointer', fontFamily: 'inherit',
  border: '1px solid #fecaca',
  background: '#fef2f2',
  color: '#b91c1c',
  opacity: deleting.value ? 0.6 : 1,
  transition: 'all 0.15s',
}))
// Each copy is a new link of the load's own (lib/loadTrackLink.js): it shows the driver's
// name until the load is delivered, and the load's links can all be revoked at once.
async function copyTrackingLink() {
  if (!loadIdValue.value || selectedLoadIdWithheld.value) return
  let url
  try {
    url = await newTrackLink(api, String(loadIdValue.value), window.location.origin)
  } catch (e) {
    toast(e && e.message ? e.message : 'The tracking link could not be made. Try again.', 'error')
    return
  }
  try {
    await navigator.clipboard.writeText(url)
    linkCopied.value = true
    if (linkCopiedTimer) clearTimeout(linkCopiedTimer)
    linkCopiedTimer = setTimeout(() => { linkCopied.value = false }, 1500)
  } catch {
    // Clipboard API blocked (non-HTTPS, permission, etc.) — fall back to prompt
    window.prompt('Copy this tracking link:', url)
  }
}
const isSelectedLoadCompleted = computed(() => {
  if (!selectedJob.value) return false
  const sc = props.headers.find(h => /status/i.test(h))
  return sc && /^(delivered|completed|pod received)$/i.test((selectedJob.value[sc] || '').trim())
})
// A delivered load has no live position of its own: the truck's current fix is
// about whatever it does next, so the map shows the planned lane instead.
const mapDriverPosition = computed(() => isSelectedLoadCompleted.value ? null : selectedDriverPosition.value)
// The planned lane for the one map, from LoadHaulSection's /haul read.
const plannedLane = ref({ status: 'loading' })
function onPlannedLane(lane) { plannedLane.value = lane }
watch(() => props.jobs, (jobs) => { jobs.forEach(j => { if (!(j._rowIndex in statusSelections)) statusSelections[j._rowIndex] = ''; if (!(j._rowIndex in reassignSelections)) reassignSelections[j._rowIndex] = '' }) }, { immediate: true })
const mapHeaders = computed(() => {
  const h = [...props.headers]
  if (selectedJob.value && selectedJob.value['Origin Lat'] && !h.some(c => /origin.*lat/i.test(c))) {
    h.push('Origin Lat', 'Origin Lng', 'Dest Lat', 'Dest Lng')
  }
  return h
})
const statusCol = computed(() => props.headers.find(h => /status/i.test(h)) || ''); const driverCol = computed(() => props.headers.find(h => /driver/i.test(h)) || '')
function getCurrentStatus(j) { return statusCol.value ? (j[statusCol.value] || '') : '' }
function getCurrentDriver(j) { return driverCol.value ? (j[driverCol.value] || '') : '' }
function formatPingAge(ms) {
  if (ms == null || isNaN(ms)) return ''
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m`
  const h = Math.round(m / 60)
  return `${h}h`
}
function isBusy(d) { return props.busyDrivers.includes(normDriver(d)) }
// Per Desilas Knox (client request): a dispatcher can queue a load onto a driver
// who's already busy — the new load sits behind their active work and starts
// when they finish. Mirrors JobBoardTab's queue-confirm flow. We only have the
// busyDrivers list here (no queue count), so the confirm omits an exact position.
const pendingReassign = ref(null)
function confirmReassign(j) {
  const d = reassignSelections[j._rowIndex]; if (!d) return
  // Reassigning onto a different, already-busy driver queues the load instead of
  // replacing their active one — confirm before posting. Skip when the target is
  // the driver already on this load (a no-op move shouldn't open the modal).
  if (normDriver(d) !== normDriver(getCurrentDriver(j)) && isBusy(d)) {
    pendingReassign.value = { job: j, driver: d }; return
  }
  if (confirm(`Reassign to ${d}?`)) { emit('reassign', { rowIndex: j._rowIndex, newDriver: d, job: j }); reassignSelections[j._rowIndex] = '' }
}
const pendingReassignMessage = computed(() => {
  const p = pendingReassign.value
  if (!p) return ''
  return `${p.driver} is already on a load. This load will be queued behind their current work — they'll get it when they finish their active load. Continue?`
})
function confirmQueueReassign() {
  if (!pendingReassign.value) return
  const { job, driver } = pendingReassign.value
  emit('reassign', { rowIndex: job._rowIndex, newDriver: driver, job })
  reassignSelections[job._rowIndex] = ''
  pendingReassign.value = null
}
// Cancelling drops the load from every KPI, wipes the driver assignment and
// pushes "cancelled" to their phone. This used to be a bare
// confirm('Cancel this assignment?') that named no load at all — so the prompt
// for the right row and the wrong row were identical, and on 2026-08-05 a live
// $1,050 load was cancelled instead of the one the broker had called off.
// The dialog now states exactly what is being cancelled and requires a reason,
// which is stored on the status-history row (server rejects a blank one).
const pendingCancel = ref(null)
const cancelReason = ref('')
const payCol = computed(() => props.headers.find(h => /^\s*payment\s*$/i.test(h)) || '')
const cancelMessage = computed(() => {
  const j = pendingCancel.value
  if (!j) return ''
  const id = (loadIdCol.value ? j[loadIdCol.value] : '') || 'this load'
  const drv = getCurrentDriver(j)
  const route = [j._pickupLocation, j._dropLocation].filter(Boolean).join(' → ')
  const pay = payCol.value ? (j[payCol.value] || '').toString().trim() : ''
  return `Load ${id}${drv ? ` — assigned to ${drv}` : ''}.`
    + (route ? `\n${route}` : '')
    + (pay ? `\nPayment: ${pay}` : '')
    + `\n\nThis removes it from every list and KPI and notifies the driver. Check the load number above before continuing.`
})
function confirmCancel(j) { pendingCancel.value = j; cancelReason.value = '' }
function runCancel() {
  const j = pendingCancel.value
  if (!j || cancelReason.value.trim().length < 3) return
  emit('cancel', { rowIndex: j._rowIndex, job: j, reason: cancelReason.value.trim() })
  pendingCancel.value = null
  cancelReason.value = ''
}
function confirmStatusUpdate(j) { const s = statusSelections[j._rowIndex]; if (!s) return; if (confirm(`Update to "${s}"?`)) { emit('status-update', { rowIndex: j._rowIndex, newStatus: s, job: j }); statusSelections[j._rowIndex] = '' } }
function closeDetail() { selectedJob.value = null; selectedDriverPosition.value = null; linkCopied.value = false; if (linkCopiedTimer) { clearTimeout(linkCopiedTimer); linkCopiedTimer = null }; closeDeleteConfirm() }
// Factored loads (Triumph): the row's `_factoring` after a change, then a refresh.
async function onFactoringChanged(patch) {
  if (selectedJob.value && patch) selectedJob.value = { ...selectedJob.value, _factoring: patch }
  try { await dashStore.refresh() } catch { /* the socket refresh will catch up */ }
}
// The Driver instructions section changed this load's review codes: refresh the lists,
// then give the open load its fresh codes so its badge follows.
async function onInstructionsChanged() {
  try { await dashStore.refresh() } catch { /* the socket refresh will catch up */ }
  await nextTick()
  const codes = freshInstructionCodes(selectedJob.value, props.jobs)
  if (codes && selectedJob.value) selectedJob.value = { ...selectedJob.value, _instructionsReview: codes }
}

function openOverride() {
  if (!loadRefValue.value) return
  // Pre-select the current status so it's a one-step change for the common case
  // of "fix the typo" rather than always defaulting to a fresh value.
  overrideStatus.value = (statusCol.value && selectedJob.value ? (selectedJob.value[statusCol.value] || '') : '') || statusOptions[0]
  overrideReason.value = ''
  overrideError.value = ''
  showOverride.value = true
}

function closeOverride() {
  if (overriding.value) return
  showOverride.value = false
}

function openEdit() {
  if (!selectedJob.value) return
  editError.value = ''
  editBaseline = Object.fromEntries(props.headers.map(col => [col, selectedJob.value[col] || '']))
  for (const col of editableHeaders.value) {
    // A withheld column, or a cell holding withheld contact details, must not
    // acquire a key at all: submitEdit falls back to the row's own (redacted)
    // value when the key is absent, which equals its baseline, so the server
    // leaves the stored value as it is.
    if (withheldCols.value.has(col) || contactCells.value.has(col)) { delete editForm[col]; continue }
    editForm[col] = selectedJob.value[col] || ''
  }
  showEdit.value = true
}

function closeEdit() {
  if (saving.value) return
  showEdit.value = false
}

async function submitEdit() {
  if (!selectedJob.value || saving.value) return
  const rowIndex = selectedJob.value._rowIndex
  if (!rowIndex) { editError.value = 'Row index missing — cannot save.'; return }
  saving.value = true
  editError.value = ''
  try {
    // values MUST be built from props.headers (sheet column order). selectedJob
    // carries derived fields like _pickupStreet / _rowIndex that must not appear
    // in the PUT payload.
    const has = (obj, col) => Object.prototype.hasOwnProperty.call(obj, col)
    // A column the modal did not open with counts as not edited.
    const opened = col => (has(editBaseline, col) ? editBaseline[col] : (selectedJob.value[col] || ''))
    const values = props.headers.map(col => (has(editForm, col) ? editForm[col] : opened(col)))
    // Same order as values: a cell equal to its baseline was not edited, and
    // the server leaves it as the sheet holds it now (see editBaseline).
    const baseline = props.headers.map(opened)
    // A load whose Load ID this user is served withheld: its key confirms the row
    // (the served ID can't, when it is blank or another row reads the same).
    const body = selectedJob.value._loadKey ? { values, baseline, loadId: selectedJob.value._loadKey } : { values, baseline }
    // A new driver recorded off on the load's days: "Assign anyway" re-sends
    // the same save confirmed; "Keep as is" leaves the editor open.
    const sent = await withOffDutyConfirm((confirmOffDuty) => api.put(
      `/api/data/${rowIndex}?sheet=${encodeURIComponent('Job Tracking')}`,
      confirmOffDuty ? { ...body, confirmOffDuty: true } : body
    ))
    if (sent && sent.offDutyDeclined) return
    const patch = {}
    for (const col of editableHeaders.value) {
      if (withheldCols.value.has(col) || contactCells.value.has(col)) continue
      patch[col] = editForm[col]
    }
    selectedJob.value = { ...selectedJob.value, ...patch }
    showEdit.value = false
    await dashStore.refresh()
  } catch (err) {
    editError.value = (err && err.message) || 'Failed to save changes.'
  } finally {
    saving.value = false
  }
}

async function submitOverride() {
  if (!loadRefValue.value || overriding.value) return
  if (overrideReason.value.trim().length < 5) {
    overrideError.value = 'Reason must be at least 5 characters.'
    return
  }
  overriding.value = true
  overrideError.value = ''
  try {
    await api.put(`/api/loads/${encodeURIComponent(loadRefValue.value)}/status-override`, {
      newStatus: overrideStatus.value,
      reason: overrideReason.value.trim(),
    })
    showOverride.value = false
    // Patch the in-modal job so the user sees the new status without needing
    // to close and reopen. The dashboard refresh below picks up the canonical
    // value from the sheet on the next pass.
    if (selectedJob.value && statusCol.value) {
      selectedJob.value = { ...selectedJob.value, [statusCol.value]: overrideStatus.value }
    }
    emit('status-update', { rowIndex: selectedJob.value?._rowIndex || 0, newStatus: overrideStatus.value, job: selectedJob.value, _override: true })
  } catch (err) {
    overrideError.value = (err && err.message) || 'Failed to override status.'
  } finally {
    overriding.value = false
  }
}

function closeDeleteConfirm() {
  showDeleteConfirm.value = false
  deleteError.value = ''
}

async function runDelete() {
  if (!loadIdValue.value || deleting.value) return
  deleting.value = true
  deleteError.value = ''
  try {
    await dashStore.deleteLoad(loadIdValue.value)
    showDeleteConfirm.value = false
    const deletedId = loadIdValue.value
    closeDetail()
    emit('deleted', { loadId: deletedId })
  } catch (err) {
    // Was a bare `catch {}` whose comment promised a toast "via watcher" that
    // does not exist — a failed delete produced no feedback at all and left the
    // confirm open, which reads as a hung click. The server now returns 409
    // PERIOD_FINALIZED naming the closed month and saying nothing was changed; discarding
    // that is how an admin retries, gives up, and never learns why.
    deleteError.value = (err && err.message) || 'Failed to delete this load.'
    toast(deleteError.value, 'error')
  } finally {
    deleting.value = false
  }
}

// When the parent passes focusLoadId (e.g. /dashboard?load=LD-123 from a
// notification click), auto-open that load's detail modal. Matches by Load
// ID case-insensitively, or by the load's key when the notice named it by one
// (loadMatches()). Emits focus-consumed so the parent can clear the
// query param and avoid re-triggering on refresh.
watch([() => props.focusLoadId, () => props.jobs], ([focus, jobs]) => {
  if (!focus || !jobs || jobs.length === 0) return
  const lc = props.headers.find(h => /load.?id|job.?id/i.test(h))
  if (!lc) return
  if (selectedJob.value && loadMatches(selectedJob.value, focus, lc)) return
  const match = jobs.find(j => loadMatches(j, focus, lc))
  if (match) {
    openDetail(match)
    emit('focus-consumed')
  }
}, { immediate: true })
async function openDetail(job) {
  docError.value = ''; deletingDocId.value = null; docsWithheldNote.value = ''
  selectedJob.value = { ...job }; selectedDriverPosition.value = null; loadDocs.value = []; loadingDocs.value = true; loadRating.value = 0
  plannedLane.value = { status: 'loading' }
  const dc = props.headers.find(h => /driver/i.test(h)); const dn = dc ? (job[dc] || '').trim() : ''
  // The load's key when its Load ID is withheld from this user, else its ID (loadRef()).
  const lc = props.headers.find(h => /load.?id|job.?id/i.test(h)); const lid = loadRef(job, lc).trim()
  const p = []
  // The panel names each driver by the directory's spelling, the sheet's Driver
  // cell may space or case it otherwise: both are compared as the server's
  // normalizeDriverName() does (normDriver()). fixAt is when the ELD took the
  // fix, so the map can say how old it is and drop a stale ETA (B11); a row
  // without a timestamp falls back to its age at this read.
  if (dn) p.push(api.get('/api/locations/latest').then(d => { const l = (d.locations||[]).find(x => normDriver(x.driver) === normDriver(dn) && x.latitude); if (l) selectedDriverPosition.value = { latitude: l.latitude, longitude: l.longitude, source: l.source || '', lastPingAge: l.lastPingAge != null ? l.lastPingAge : null, fixAt: l.timestamp || (Number.isFinite(l.lastPingAge) ? Date.now() - l.lastPingAge : null) } }).catch(() => {}))
  if (lid) p.push(api.get(`/api/documents/${encodeURIComponent(lid)}`).then(r => { loadDocs.value = r.documents || []; docsWithheldNote.value = r.documentsWithheld ? (r.note || 'A Super Admin can open these documents.') : '' }).catch(() => {}))
  if (lid) p.push(api.get(`/api/load-ratings/${encodeURIComponent(lid)}`).then(r => { loadRating.value = r.rating || 0 }).catch(() => {}))
  const hasLatCol = props.headers.some(h => /origin.*lat|pickup.*lat|dest.*lat|drop.*lat/i.test(h))
  if (!hasLatCol && lid) p.push(api.get(`/api/geocode/load/${encodeURIComponent(lid)}`).then(g => {
    if (g.originLat) { selectedJob.value['Origin Lat'] = g.originLat; selectedJob.value['Origin Lng'] = g.originLng }
    if (g.destLat) { selectedJob.value['Dest Lat'] = g.destLat; selectedJob.value['Dest Lng'] = g.destLng }
  }).catch(() => {}))
  await Promise.all(p); loadingDocs.value = false
}
async function submitRating(r) {
  if (!selectedJob.value) return
  const lc = props.headers.find(h => /load.?id|job.?id/i.test(h)); const lid = lc ? (selectedJob.value[lc] || '').trim() : ''
  const dc = props.headers.find(h => /driver/i.test(h)); const dn = dc ? (selectedJob.value[dc] || '').trim() : ''
  if (!lid || !dn) return
  try { await api.put(`/api/load-ratings/${encodeURIComponent(lid)}`, { rating: r, driverName: dn }); loadRating.value = r } catch {}
}
const brokerSourceCol = computed(() => props.headers.find(h => /broker/i.test(h)) || null); const phoneSourceCol = computed(() => props.headers.find(h => /phone/i.test(h)) || null)
// See JobBoardTab for the rationale — Pickup/Drop-off columns now render
// server-enriched "City, ST ZIP" strings instead of broker-reference blobs.
const ORIGIN_KW_RE = /origin|pickup|shipper/i
const DEST_KW_RE = /dest|drop|receiver|delivery/i
const displayCols = computed(() => {
  const kw = ['load', 'status', 'driver', 'origin', 'pickup', 'destination', 'drop', 'rate', 'delivery']
  const raw = []
  for (const k of kw) {
    const c = props.headers.find(h => new RegExp(k, 'i').test(h) && !raw.includes(h))
    if (c) raw.push(c)
  }
  const base = (raw.length < 3 ? props.headers.slice(0, 8) : raw)
    .filter(c => c !== brokerSourceCol.value && c !== phoneSourceCol.value && !/lat|lng|lon/i.test(c))
  const out = []
  let pickupDone = false
  let dropDone = false
  for (const col of base) {
    if (!pickupDone && ORIGIN_KW_RE.test(col) && !/lat|lng|lon|date|time|appt|eta/i.test(col)) {
      out.push('Pickup')
      pickupDone = true
      continue
    }
    if (!dropDone && DEST_KW_RE.test(col) && !/lat|lng|lon|date|time|appt|eta/i.test(col)) {
      out.push('Drop-off')
      dropDone = true
      continue
    }
    out.push(col)
  }
  if (!pickupDone) out.splice(Math.min(3, out.length), 0, 'Pickup')
  if (!dropDone) out.splice(Math.min(4, out.length), 0, 'Drop-off')
  return out
})
function cellValue(j, c) {
  if (c === 'Pickup') return j._pickupLocation || '\u2014'
  if (c === 'Drop-off') return j._dropLocation || '\u2014'
  const v = j[c] || ''
  const p = parseJsonCell(v)
  return p ? (p.Name || p.name || Object.values(p).filter(Boolean).join(' \u2022 ')) : v
}
// Two-line address parts for the synthetic Pickup/Drop-off columns (see JobBoardTab).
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
// The Dispatcher Load ID plan (PR 2): every per-load call names the load by
// loadRef() (its key when this user is served its Load ID withheld, else the ID);
// the screen shows loadIdShown() ("[contact withheld]" for an ID that is only
// contact, served blank); such a load has no tracking link to copy.
const loadRefValue = computed(() => (selectedJob.value ? loadRef(selectedJob.value, loadIdCol.value) : ''))
const loadIdShownValue = computed(() => (selectedJob.value ? loadIdShown(selectedJob.value, loadIdCol.value) : ''))
const selectedLoadIdWithheld = computed(() => !!selectedJob.value && loadIdWithheld(selectedJob.value, loadIdCol.value))
const docsWithheldNote = ref('')
const selectedJobDriverName = computed(() => { if (!selectedJob.value) return ''; const c = props.headers.find(h => /driver/i.test(h)); return c ? (selectedJob.value[c] || '').toString().trim() : '' })

// GET /api/documents/:loadId serves uploaded_at as ISO with 'Z'. Never swap this
// for a raw SQLite stamp: those are UTC with no zone marker, so the browser reads
// them as local and a POD uploaded at 2am shows on the previous day in Houston.
const fmtUploaded = (t) => fmtTimestamp(t)

// POD management on an ACTIVE load. Desilas asked for this on 2026-08-05 after
// finding two PODs on one in-progress load and no way to remove either; it had
// been scoped to Completed loads only, on the earlier read that completed was
// what he meant.
//
// Super Admin only, matching Completed loads and the server's own role gate on
// DELETE /api/documents/:id. Upload stays open to dispatchers — attaching a POD a
// driver emailed in is routine, removing one is not.
const canManageDocs = computed(() => auth.isSuperAdmin)
const deletingDocId = ref(null)
const docError = ref('')
const docErrorKind = ref('error')
const docErrorStyle = computed(() => ({
  margin: '0 0 0.5rem',
  padding: '0.5rem 0.65rem',
  borderRadius: '6px',
  fontSize: '0.78rem',
  lineHeight: '1.35',
  background: docErrorKind.value === 'blocked' ? '#fffbeb' : '#fef2f2',
  color: docErrorKind.value === 'blocked' ? '#92400e' : '#991b1b',
  border: '1px solid ' + (docErrorKind.value === 'blocked' ? '#fde68a' : '#fecaca'),
}))

// The confirm names the FILE. These are near-identical machine names
// (2218094_POD_1785896106322.pdf), so a bare "are you sure?" does not tell you
// which of two PODs is about to go — which is exactly the situation Desilas is in.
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
    // flattening that to "Delete failed" throws away the only useful part.
    const serverSaid = err && err.data && err.data.error
    docErrorKind.value = err && err.status === 409 ? 'blocked' : 'error'
    docError.value = serverSaid
      ? String(err.data.error)
      : `Couldn't delete ${label} — ${(err && err.message) || 'please try again.'}`
  } finally {
    deletingDocId.value = null
  }
}

async function refreshDocs() {
  if (!loadRefValue.value) return
  try {
    const r = await api.get(`/api/documents/${encodeURIComponent(loadRefValue.value)}`)
    loadDocs.value = r.documents || []
    docsWithheldNote.value = r.documentsWithheld ? (r.note || 'A Super Admin can open these documents.') : ''
  } catch {
    // Keep existing list on transient failure; the upload itself already succeeded.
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
/* Refusal text inside the delete confirm. `pre-line` because the server's
   period message is a full sentence with a remedy and wraps to several lines. */
.delete-error {
  margin: 0;
  padding: 0.6rem 0.7rem;
  border: 1px solid #fecaca;
  border-radius: 0.4rem;
  background: #fef2f2;
  color: #b91c1c;
  font-size: 0.8rem;
  line-height: 1.35;
  white-space: pre-line;
}
/* An unconfirmed rate-con pickup date, amber like the Needs Review badge; the
   button wraps under the text on a phone. */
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
.mobile-load-list {
  display: flex;
  flex-direction: column;
  gap: 0.65rem;
  padding: 0.25rem;
}
.mobile-load-card {
  background: #fff;
  border: 1px solid #e2e8f0;
  border-radius: 10px;
  padding: 0.85rem 0.95rem;
  display: flex;
  flex-direction: column;
  gap: 0.55rem;
  cursor: pointer;
  transition: border-color 0.15s;
}
.mobile-load-card:active { border-color: #0f3460; }
.mobile-load-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
}
.mobile-load-id {
  font-family: 'JetBrains Mono', ui-monospace, monospace;
  font-weight: 700;
  font-size: 0.92rem;
  color: #0f172a;
}
.mobile-load-route {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  padding-top: 0.35rem;
  border-top: 1px solid #f1f5f9;
}
.mobile-load-row {
  display: flex;
  gap: 0.5rem;
  font-size: 0.82rem;
}
.mobile-load-label {
  width: 70px;
  color: #94a3b8;
  font-weight: 600;
  font-size: 0.7rem;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  flex-shrink: 0;
}
.mobile-load-actions {
  display: flex;
  gap: 0.5rem;
  padding-top: 0.55rem;
  border-top: 1px solid #f1f5f9;
}
.mobile-load-action { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 0.25rem; }
.mobile-load-action-label {
  font-size: 0.6rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: #94a3b8;
}
.mobile-load-action-row {
  display: flex;
  gap: 0.25rem;
  align-items: center;
}
.mobile-load-select { flex: 1; min-width: 0; }
/* Load detail header on a phone (below the 768 px isMobile breakpoint): the
   actions take their own rows under the title, wrapping as needed, instead of
   running past the dialog's right edge, where Edit and Delete could not be
   reached at 390 px. The title keeps clear of the dialog's Close button. From
   768 px up the header is one row, as before. */
@media (max-width: 767px) {
  .detail-head { flex-wrap: wrap; }
  .detail-title { padding-right: 1.5rem; }
  .detail-actions { flex-wrap: wrap; }
}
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
/* Two-line address: street on line 1, "City, ST ZIP" muted on line 2. */
.addr-cell, .addr-stack { display: flex; flex-direction: column; min-width: 0; line-height: 1.25; }
.addr-street { font-weight: 500; }
.addr-csz { font-size: 0.92em; color: #64748b; }

/* POD delete — same control as Completed loads, so the two tabs behave alike. */
.doc-del {
  display: inline-flex; align-items: center; justify-content: center;
  width: 22px; height: 22px; padding: 0;
  border: 0; border-radius: 4px; background: transparent;
  color: #94a3b8; font-size: 1.05rem; line-height: 1; cursor: pointer;
  transition: color 0.12s, background 0.12s;
}
.doc-del:hover:not(:disabled) { color: #dc2626; background: #fef2f2; }
.doc-del:focus-visible { outline: 2px solid #dc2626; outline-offset: 1px; }
.doc-del:disabled { cursor: progress; color: #94a3b8; }
.doc-del-spin {
  width: 11px; height: 11px;
  border: 2px solid #cbd5e1; border-top-color: #64748b; border-radius: 50%;
  animation: doc-del-spin 0.7s linear infinite;
}
@keyframes doc-del-spin { to { transform: rotate(360deg); } }

/* Cancel-confirm reason field. Deliberately plain so it inherits the confirm
   dialog's surface rather than the table's dense styling. */
.cancel-reason-label {
  display: block;
  font-size: 0.8rem;
  font-weight: 600;
  color: var(--text);
}
.cancel-reason-req { font-weight: 400; color: var(--text-dim); }
.cancel-reason-input {
  display: block;
  width: 100%;
  margin-top: 0.35rem;
  padding: 0.5rem 0.6rem;
  font-size: 0.85rem;
  border: 1px solid var(--border, #e2e8f0);
  border-radius: 8px;
  background: var(--bg, #fff);
  color: inherit;
}
.cancel-reason-input:focus {
  outline: none;
  border-color: #94a3b8;
}
</style>
