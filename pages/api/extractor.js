const axios = require('axios');
const puppeteer = require('puppeteer');

module.exports = async function handler(req, res) {
  const { url } = req.query;
  if (!url) return res.status(400).json({ error: "Missing ?url= parameter" });

  // Validate URL format
  try {
    new URL(url);
  } catch (error) {
    return res.status(400).json({ error: "Invalid URL format" });
  }

  const m3u8Regex = /(https?:\/\/[^\s"']+\.m3u8[^\s"']*)/g;
  const linkRegex = /(https?:\/\/[^\s"'<>]+)/g;
  
  // Helper function to extract m3u8 links from content
  const extractM3u8Links = (content) => {
    const matches = content.match(m3u8Regex);
    return matches ? [...new Set(matches)] : []; // Remove duplicates
  };

  // Helper function to extract all links from content
  const extractAllLinks = (content, baseUrl) => {
    const matches = content.match(linkRegex);
    if (!matches) return [];
    
    const links = [...new Set(matches)];
    const filteredLinks = links.filter(link => {
      try {
        const linkUrl = new URL(link, baseUrl);
        // Filter out obvious non-content links
        const excludePatterns = [
          /\.(css|js|png|jpg|jpeg|gif|svg|ico|woff|woff2|ttf|xml|json)$/i,
          /\/(css|js|fonts|images|img|assets|feeds)\//i,
          /(facebook|twitter|instagram|linkedin|youtube|google|gstatic|googleapis|googletagmanager|w3\.org|ogp\.me)\.com/i,
          /(analytics|tracking|ads|advertisement|feeds|feed|rss)/i,
          /\.(woff|woff2|ttf|eot)\)/i,
          /gstatic\.com/i,
          /blogger\.com/i,
          /templateify\.com/i
        ];
        
        // Only keep links that seem like they could contain video content
        const keepPatterns = [
          /\/(video|stream|live|watch|play|player|embed)/i,
          /\.(html|htm|php|asp|jsp)$/i,
          /\?(.*)(video|stream|live|watch|play|m|id|v)=/i
        ];
        
        const isExcluded = excludePatterns.some(pattern => pattern.test(link));
        const isRelevant = keepPatterns.some(pattern => pattern.test(link)) || 
                          link === baseUrl || 
                          link.includes(new URL(baseUrl).hostname);
        
        return !isExcluded && isRelevant;
      } catch {
        return false;
      }
    });
    
    return filteredLinks.slice(0, 10); // Limit to 10 relevant links
  };

  // Helper function to process a single URL for M3U8 links
  const processUrlForM3u8 = async (targetUrl) => {
    try {
      // Try static extraction first
      try {
        const { data } = await axios.get(targetUrl, {
          headers: { 
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36"
          },
          timeout: 10000,
          maxRedirects: 5
        });

        const staticMatches = extractM3u8Links(data);
        if (staticMatches.length > 0) {
          return { success: true, m3u8Links: staticMatches, method: "static" };
        }
      } catch (staticError) {
        // Continue to dynamic extraction
      }

      // Try dynamic extraction with Puppeteer
      let browser = null;
      try {
        browser = await puppeteer.launch({
          headless: true,
          args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
            '--disable-accelerated-2d-canvas',
            '--no-first-run',
            '--no-zygote',
            '--disable-gpu'
          ]
        });

        const page = await browser.newPage();
        await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36');
        
        const m3u8Requests = [];
        page.on('response', response => {
          const responseUrl = response.url();
          if (responseUrl.includes('.m3u8')) {
            m3u8Requests.push(responseUrl);
          }
        });

        await page.goto(targetUrl, { 
          waitUntil: 'networkidle2', 
          timeout: 15000 
        });
        await page.waitForTimeout(2000);

        const content = await page.content();
        const dynamicMatches = extractM3u8Links(content);
        const allMatches = [...new Set([...dynamicMatches, ...m3u8Requests])];

        await browser.close();

        if (allMatches.length > 0) {
          return { success: true, m3u8Links: allMatches, method: "dynamic" };
        }

        return { success: false, error: "No M3U8 links found" };

      } catch (dynamicError) {
        if (browser) await browser.close();
        // If browser fails, fall back to static extraction only
        return { success: false, error: "Browser extraction failed, static extraction only" };
      }

    } catch (error) {
      return { success: false, error: error.message };
    }
  };

  try {
    console.log(`Starting extraction for: ${url}`);
    
    // Step 1: Get the main page content and check for direct M3U8 links
    let mainPageContent = '';
    try {
      const { data } = await axios.get(url, {
        headers: { 
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36"
        },
        timeout: 10000,
        maxRedirects: 5
      });
      mainPageContent = data;
    } catch (mainPageError) {
      console.log(`Failed to fetch main page: ${mainPageError.message}`);
      return res.status(500).json({ 
        error: "Failed to fetch the main webpage",
        details: mainPageError.message 
      });
    }

    // Check for direct M3U8 links in the main page
    const directM3u8Links = extractM3u8Links(mainPageContent);
    
    // Extract all potential links from the main page
    const allLinks = extractAllLinks(mainPageContent, url);
    console.log(`Found ${allLinks.length} potential links to process`);

    // If we found direct M3U8 links and no other links to process, return early
    if (directM3u8Links.length > 0 && allLinks.length === 0) {
      console.log(`Found ${directM3u8Links.length} direct M3U8 links`);
      return res.json({
        m3u8: directM3u8Links[0],
        all: directM3u8Links,
        method: "direct",
        total: directM3u8Links.length,
        processedLinks: 1
      });
    }

    // Step 2: Process collection of links
    const results = [];
    const allFoundM3u8Links = [...directM3u8Links];
    
    // Add the original URL to the processing list if it had no direct M3U8 but has other links
    const linksToProcess = directM3u8Links.length === 0 ? [url, ...allLinks] : allLinks;
    
    console.log(`Processing ${linksToProcess.length} links for M3U8 content...`);
    
    // Process links in batches to avoid overwhelming the server
    const batchSize = 5;
    for (let i = 0; i < linksToProcess.length; i += batchSize) {
      const batch = linksToProcess.slice(i, i + batchSize);
      
      const batchPromises = batch.map(async (linkUrl, index) => {
        try {
          console.log(`Processing link ${i + index + 1}/${linksToProcess.length}: ${linkUrl}`);
          const result = await processUrlForM3u8(linkUrl);
          return {
            url: linkUrl,
            ...result
          };
        } catch (error) {
          return {
            url: linkUrl,
            success: false,
            error: error.message
          };
        }
      });

      const batchResults = await Promise.all(batchPromises);
      results.push(...batchResults);
      
      // Collect all found M3U8 links
      batchResults.forEach(result => {
        if (result.success && result.m3u8Links) {
          allFoundM3u8Links.push(...result.m3u8Links);
        }
      });
    }

    // Remove duplicates from all found links
    const uniqueM3u8Links = [...new Set(allFoundM3u8Links)];
    
    // Prepare response
    const successfulExtractions = results.filter(r => r.success);
    const failedExtractions = results.filter(r => !r.success);
    
    if (uniqueM3u8Links.length > 0) {
      console.log(`Successfully found ${uniqueM3u8Links.length} unique M3U8 links from ${successfulExtractions.length} sources`);
      return res.json({
        m3u8: uniqueM3u8Links[0],
        all: uniqueM3u8Links,
        total: uniqueM3u8Links.length,
        processedLinks: linksToProcess.length,
        successfulSources: successfulExtractions.length,
        failedSources: failedExtractions.length,
        method: "collection",
        details: results.map(r => ({
          url: r.url,
          success: r.success,
          foundLinks: r.success ? r.m3u8Links.length : 0,
          method: r.method,
          error: r.error
        }))
      });
    } else {
      return res.json({
        error: `No M3U8 links found in any of the ${linksToProcess.length} processed links`,
        processedLinks: linksToProcess.length,
        failedSources: failedExtractions.length,
        method: "collection_no_results",
        details: results.map(r => ({
          url: r.url,
          success: r.success,
          error: r.error || "No M3U8 links found"
        }))
      });
    }

  } catch (error) {
    console.error(`General error: ${error.message}`);
    return res.status(500).json({ 
      error: "Failed to process the webpage collection",
      details: error.message 
    });
  }
};
